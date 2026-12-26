import {
  type Delivery,
  type Endpoint,
  held,
  labelled,
  Records,
  sameOwner,
  samePane,
  sameSession,
} from "./record.ts";
import { boundary, matches, reconcile, type Transcript } from "./transcript.ts";
import { fits, inspect, type Screen } from "./screen.ts";
import { inputLock } from "./input.ts";

export interface Terminal {
  caller(): Promise<Endpoint>;
  locate(target: number | Endpoint): Promise<Endpoint>;
  read(owner: Endpoint): Promise<Transcript>;
  screen(owner: Endpoint): Promise<Screen>;
  type(owner: Endpoint, text?: string): Promise<void>;
  warn(owner: Endpoint): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

function conflict(d: Delivery, to: Endpoint) {
  return held(d) && (sameSession(d.to, to) || samePane(d.to, to));
}

export class Messenger {
  constructor(readonly terminal: Terminal, readonly records: Records, readonly lockDir: string) {}

  private async verify(original: Endpoint, sender = false) {
    const current = sender ? await this.terminal.caller() : await this.terminal.locate(original);
    if (!sameOwner(original, current)) {
      throw new Error(sender ? "Sender changed" : "Recipient changed");
    }
    return current;
  }

  private async edit(d: Delivery, change: Partial<Delivery>) {
    await this.records.update((list) => {
      const item = list.deliveries.find((row) => row.id === d.id);
      if (!item) throw new Error("Missing reservation");
      if (
        item.outcome === "sent" && change.link && item.link?.ref === change.link.ref &&
        item.link.time === change.link.time
      ) return;
      if (JSON.stringify(item) !== JSON.stringify(d)) throw new Error("Changed delivery");
      if (
        change.link &&
        list.deliveries.some((other) =>
          other.id !== d.id && sameSession(other.to, d.to) &&
          other.outcome !== "not typed" && (other.link?.ref === change.link!.ref ||
            (!other.link && matches(other, { ...change.link!, text: d.text, index: 0 })))
        )
      ) throw new Error("Ambiguous link");
      Object.assign(item, change);
    }, this.terminal.now());
    Object.assign(d, change);
  }

  private async recover(d: Delivery, to: Endpoint) {
    const t = this.terminal;
    if (!sameOwner(d.to, to)) {
      // A different live owner of the same terminal proves replacement. Failure
      // to look up the previous PID alone does not.
      if (
        samePane(d.to, to) && !sameSession(d.to, to) && d.to.tty === to.tty &&
        (d.to.pid !== to.pid || d.to.start !== to.start)
      ) await this.edit(d, { released: "closed" });
      return;
    }
    const snapshot = await t.read(to);
    const result = await reconcile(d, snapshot);
    await this.verify(to);
    if (result.link) {
      await this.edit(d, { outcome: "sent", link: result.link });
      return;
    }
    if (snapshot.active || inspect(await t.screen(to), to.tool) !== "empty") return;
    // Never release a writer still between text and Enter.
    using _lock = inputLock(this.lockDir, to);
    await this.verify(to);
    const current = await t.read(to);
    if (
      (await boundary(current)).digest !== (await boundary(snapshot)).digest ||
      inspect(await t.screen(to), to.tool) !== "empty"
    ) return;
    if (result.released) await this.edit(d, { released: result.released });
    else if (
      d.outcome === "typed, not entered" && snapshot.completed &&
      snapshot.completed >= (d.enter ?? d.typing) &&
      snapshot.turns.every((turn) => turn.index < d.boundary.count)
    ) await this.edit(d, { released: "cleared" });
  }

  private async pending(to: Endpoint) {
    for (const d of (await this.records.read()).deliveries.filter((d) => conflict(d, to))) {
      await this.recover(d, to);
      if (held(d)) {
        throw new Error(
          "An earlier delivery remains uncertain in tab " + to.tab + " and text may remain",
        );
      }
    }
  }

  private async reply(from: Endpoint) {
    await this.pending(from);
    const snapshot = await this.terminal.read(from);
    const latest = snapshot.turns.at(-1);
    const candidates = (await this.records.read()).deliveries.filter((d) =>
      latest && d.outcome === "sent" &&
      sameOwner(d.to, from) && d.link?.ref === latest.ref && d.link.time === latest.time &&
      matches(d, latest)
    );
    if (
      candidates.length !== 1 ||
      (await reconcile(candidates[0], snapshot)).link?.ref !== latest?.ref
    ) {
      throw new Error("Current turn has no unique verified reply address");
    }
    return { target: candidates[0].from, ref: latest!.ref };
  }

  async send(target: number | "reply", body: string) {
    const t = this.terminal;
    const source = await t.caller();
    const reply = target === "reply" ? await this.reply(source) : undefined;
    const to = await t.locate(typeof target === "number" ? target : reply!.target);
    if (reply && !sameOwner(reply.target, to)) throw new Error("Original sender changed");
    if (samePane(source, to) || sameSession(source, to) || to.tab === source.tab) {
      throw new Error("Cannot message this tab");
    }
    labelled(source, body);
    await this.pending(to);
    const deadline = t.now() + 600000;
    while (true) {
      await this.verify(source, true);
      await this.verify(to);
      const screen = await t.screen(to);
      const state = inspect(screen, to.tool);
      if (state === "prompt") throw new Error("An approval prompt or menu is open");
      if (state === "draft") throw new Error("Someone is typing there");
      if (state === "unknown") throw new Error("No input box found");
      if (t.now() > deadline) throw new Error("The tab is busy");
      if (state === "empty" && !(await t.read(to)).active) break;
      if (t.now() >= deadline) throw new Error("The tab is busy");
      await t.sleep(5000);
    }

    const attempt = await this.write(source, to, body, reply?.ref);
    // No keyboard or list lock while waiting for the receiving transcript.
    try {
      for (let n = 0; n < 4; n++) {
        if (n) await t.sleep(250);
        await this.verify(to);
        const result = await reconcile(attempt, await t.read(to));
        if (result.link) {
          await this.verify(to);
          await this.edit(attempt, { link: result.link, outcome: "sent" });
          return attempt;
        }
      }
    } catch { /* Retain the original reservation and all evidence. */ }
    throw new Error("Uncertain submission in tab " + to.tab + "; text may remain. Do not retry.");
  }

  private async write(source: Endpoint, destination: Endpoint, body: string, ref?: string) {
    const t = this.terminal;
    using _lock = inputLock(this.lockDir, destination);
    const from = await this.verify(source, true);
    const to = await this.verify(destination);
    const text = labelled(from, body);
    const initial = await t.screen(to);
    const snapshot = await t.read(to);
    if (inspect(initial, to.tool) !== "empty" || snapshot.active || !fits(initial, text)) {
      throw new Error("No readable empty input of sufficient size");
    }
    const position = await boundary(snapshot);
    const d: Delivery = {
      id: crypto.randomUUID(),
      from,
      to,
      text,
      boundary: position,
      typing: t.now(),
      outcome: "pending",
    };
    await this.records.update((list) => {
      if (list.deliveries.some((other) => conflict(other, to))) {
        throw new Error("Recipient reserved");
      }
      d.typing = t.now();
      list.deliveries.push(d);
    }, t.now());
    const check = async (draft: string) => {
      const current = await this.verify(from, true);
      await this.verify(to);
      if (current.tab !== from.tab || (ref && (await t.read(current)).turns.at(-1)?.ref !== ref)) {
        return false;
      }
      const now = await t.read(to);
      if (now.active || (await boundary(now)).digest !== position.digest) return false;
      const s = await t.screen(to);
      // A cursor at the expected column can still hide a second line of
      // unsent text below it. Do not submit if the surrounding rows changed.
      const footer = s.lines.slice(s.y + 1).filter((line) => line.length);
      const prior = initial.lines.slice(initial.y + 1).filter((line) => line.length);
      if (
        JSON.stringify(footer) !== JSON.stringify(prior) ||
        s.width !== initial.width || s.height !== initial.height ||
        s.viewers !== initial.viewers
      ) return false;
      return inspect(s, to.tool, draft);
    };
    if (await check("").catch(() => false) !== "empty") {
      await this.edit(d, { outcome: "not typed" });
      throw new Error("Tab " + to.tab + " changed before typing");
    }
    let typed = false;
    let entering = false;
    try {
      await t.type(to, text);
      typed = true;
      await this.edit(d, { enter: t.now() });
      // send-keys returns before the TUI has necessarily painted its input.
      // Only tolerate an empty box or an exact prefix while it catches up.
      const deadline = t.now() + 1000;
      for (let n = 0;; n++) {
        const state = await check(text);
        if (t.now() > deadline) throw new Error("Redraw timed out");
        if (state === "exact") break;
        if (n >= 20 || (state !== "empty" && state !== "partial")) {
          throw new Error("Changed draft");
        }
        await t.sleep(25);
      }
      entering = true;
      await t.type(to);
      return d;
    } catch {
      const screen = await t.screen(to).catch(() => undefined);
      if (!screen || inspect(screen, to.tool) === "prompt") await t.warn(to).catch(() => {});
      if (typed && !entering) {
        try {
          await this.edit(d, { outcome: "typed, not entered" });
        } catch { /* Earlier durable evidence keeps the reservation. */ }
      }
      throw new Error(
        "Check tab " + to.tab + " for remaining text. " +
          (typed && !entering ? "Enter withheld." : "Delivery uncertain."),
      );
    }
  }
}
