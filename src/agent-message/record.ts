import { isDeepStrictEqual } from "node:util";

/** Private append history, one replaceable record per attempt. Times are UTC milliseconds. */
export type Tool = "claude" | "codex" | "agy";
export interface Endpoint {
  tool: Tool;
  session: string;
  server: number;
  pane: number;
  tab: number;
  pid: number;
  start: string;
  tty: string;
}
export interface Link {
  ref: string;
  time: number;
}
export interface Delivery {
  id: string;
  from: Endpoint;
  to: Endpoint;
  text: string;
  boundary: { count: number; digest: string };
  typing: number;
  enter?: number;
  outcome: "pending" | "not typed" | "typed, not entered" | "sent";
  link?: Link;
  released?: Link | "cleared" | "closed";
}
export interface Ledger {
  coverageStart: number;
  deliveries: Delivery[];
}

export type Recipient = Pick<Endpoint, "tool" | "session">;
export const sameSession = (a: Recipient, b: Recipient) =>
  a.tool === b.tool && a.session === b.session;
export const samePane = (a: Endpoint, b: Endpoint) => a.server === b.server && a.pane === b.pane;
export const sameOwner = (a: Endpoint, b: Endpoint) =>
  sameSession(a, b) && samePane(a, b) && a.pid === b.pid && a.start === b.start && a.tty === b.tty;
export const held = (d: Delivery) =>
  !d.released && d.outcome !== "sent" && d.outcome !== "not typed";

export function normalize(body: string): string {
  const text = body.replace(/\r\n|[\r\n\u0085\u2028\u2029]/gu, " ");
  if (
    !text.trim() ||
    /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]|\[(?:End of message|Message) from /u.test(text)
  ) {
    throw new Error("Refused blank, unsafe or already labelled message");
  }
  return text;
}

export function labels(from: Endpoint) {
  const source = from.tool + " in tab " + from.tab + ", not Josh]";
  return ["[Message from " + source + " ", " [End of message from " + source];
}

export function labelled(from: Endpoint, body: string) {
  const [first, last] = labels(from);
  const text = first + normalize(body) + last;
  if (text.length > 8000) throw new Error("Labelled message exceeds 8,000 characters");
  return text;
}

const number = (n: number) => Number.isSafeInteger(n) && n >= 0;
const id = (s: string) => typeof s === "string" && /^[A-Za-z0-9_.:-]+$/.test(s);
const endpoint = (e: Endpoint) =>
  ["claude", "codex", "agy"].includes(e.tool) && id(e.session) &&
  number(e.server) && e.server > 0 && number(e.pane) && number(e.tab) && number(e.pid) &&
  e.pid > 0 &&
  typeof e.start === "string" && /^\d+$/.test(e.start) && typeof e.tty === "string" &&
  /^\/dev\/pts\/\d+$/.test(e.tty);
const validLink = (link: Link, d: Delivery) =>
  id(link.ref) && number(link.time) && link.time >= d.typing;

function validate(list: Ledger) {
  if (!number(list.coverageStart)) throw new Error("Invalid coverage");
  const ids = new Set<string>();
  const links = new Set<string>();
  for (const d of list.deliveries) {
    if (
      !endpoint(d.from) || !endpoint(d.to) || !id(d.id) || ids.has(d.id) ||
      !number(d.typing) || !number(d.boundary.count) || typeof d.boundary.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(d.boundary.digest) ||
      !["pending", "not typed", "typed, not entered", "sent"].includes(d.outcome) ||
      (d.enter !== undefined &&
        (!number(d.enter) || d.enter < d.typing || d.outcome === "not typed")) ||
      (d.link !== undefined) !== (d.outcome === "sent") ||
      (d.released !== undefined && (d.outcome === "sent" || d.outcome === "not typed" ||
        !(d.released === "closed" ||
          (d.released === "cleared" && d.outcome === "typed, not entered") ||
          (typeof d.released === "object" && validLink(d.released, d)))))
    ) throw new Error("Invalid delivery");
    const [first, last] = labels(d.from);
    if (labelled(d.from, d.text.slice(first.length, -last.length)) !== d.text) {
      throw new Error("Invalid labels");
    }
    ids.add(d.id);
    if (d.link) {
      const key = JSON.stringify([d.to.tool, d.to.session, d.link.ref]);
      if (d.enter === undefined || !validLink(d.link, d) || links.has(key)) {
        throw new Error("Invalid delivery link");
      }
      links.add(key);
    }
  }
}

export function prune(list: Ledger, now: number) {
  const cutoff = now - 30 * 86400000;
  list.deliveries = list.deliveries.filter((d) => {
    if (d.outcome !== "sent" && d.outcome !== "not typed") return true;
    const last = Math.max(d.enter ?? d.typing, d.link?.time ?? 0);
    if (last >= cutoff) return true;
    list.coverageStart = Math.max(list.coverageStart, last + 1, (d.enter ?? d.typing) + 60001);
    return false;
  });
}

function check(info: Deno.FileInfo, dir = false) {
  if (
    !(dir ? info.isDirectory : info.isFile && info.nlink === 1) ||
    ((info.mode ?? 0) & 0o777) !== (dir ? 0o700 : 0o600)
  ) throw new Error("Expected private state");
}

export function privateLock(path: string) {
  try {
    check(Deno.lstatSync(path));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const file = Deno.openSync(path, { create: true, write: true, mode: 0o600 });
  try {
    const entry = Deno.lstatSync(path);
    check(entry);
    if (file.statSync().ino !== entry.ino) throw new Error("Lock changed");
    return file;
  } catch (error) {
    file.close();
    throw error;
  }
}

export class Records {
  constructor(readonly dir: string) {}

  async install(now: number) {
    try {
      await Deno.mkdir(this.dir, { mode: 0o700 });
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
      await this.read();
      return;
    }
    await this.locked(() => this.replace({ coverageStart: now, deliveries: [] }));
  }

  private async locked<T>(fn: () => T): Promise<T> {
    try {
      check(await Deno.lstat(this.dir), true);
      using lock = privateLock(this.dir + "/sent.lock");
      await lock.lock(true);
      return fn();
    } catch {
      throw new Error("Cannot verify or update " + this.dir + "/sent.jsonl");
    }
  }

  private load(): Ledger {
    const path = this.dir + "/sent.jsonl";
    check(Deno.lstatSync(path));
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Deno.readFileSync(path));
    if (!raw.endsWith("\n")) throw new Error("Truncated history");
    const [header, ...deliveries] = raw.slice(0, -1).split("\n").map((line) => JSON.parse(line));
    if (Object.keys(header).length !== 1) throw new Error("Invalid header");
    // A copied row is the same attempt. Contradictory versions must never pick a winner.
    const unique = new Map<string, Delivery>();
    for (const delivery of deliveries) {
      const prior = unique.get(delivery.id);
      if (prior && !isDeepStrictEqual(prior, delivery)) throw new Error("Conflicting delivery");
      unique.set(delivery.id, delivery);
    }
    const list = { coverageStart: header.coverageStart, deliveries: [...unique.values()] };
    validate(list);
    return list;
  }

  private replace(list: Ledger) {
    validate(list);
    const temp = this.dir + "/sent.tmp";
    try {
      Deno.removeSync(temp);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
    const lines = [{ coverageStart: list.coverageStart }, ...list.deliveries].map((row) =>
      JSON.stringify(row)
    );
    using file = Deno.openSync(temp, { createNew: true, write: true, mode: 0o600 });
    let bytes = new TextEncoder().encode(lines.join("\n") + "\n");
    while (bytes.length) bytes = bytes.subarray(file.writeSync(bytes));
    file.syncSync();
    Deno.renameSync(temp, this.dir + "/sent.jsonl");
  }

  read() {
    return this.locked(() => this.load());
  }

  /** Writers publish by atomic rename. Read-only hooks must never create a lock or history. */
  snapshot(): Ledger {
    check(Deno.lstatSync(this.dir), true);
    return this.load();
  }

  update(edit: (list: Ledger) => void, now: number) {
    return this.locked(() => {
      const list = this.load();
      edit(list);
      prune(list, now);
      this.replace(list);
    });
  }
}

if (import.meta.main) {
  const dir = Deno.args[0];
  try {
    await new Records(dir).install(Date.now());
  } catch {
    console.error("Cannot initialize or verify " + dir + "/sent.jsonl");
    Deno.exit(1);
  }
}
