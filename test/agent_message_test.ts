import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { argumentsForMessage } from "../src/agent-message/cli.ts";
import { Messenger, type Terminal } from "../src/agent-message/deliver.ts";
import { inputLock } from "../src/agent-message/input.ts";
import { type Endpoint, labelled, Records, type Tool } from "../src/agent-message/record.ts";
import { fits, inspect, sameFooter, type Screen } from "../src/agent-message/screen.ts";
import { boundary, reconcile, transcript } from "../src/agent-message/transcript.ts";

import { from, iso, json, row, setup, to } from "./fixtures/agent_messages.ts";
const mark = { claude: "❯", codex: "›", agy: ">" };
function view(tool: Tool, text = "", width = 110): Screen {
  const value = mark[tool] + " " + text;
  const lines = [];
  for (let i = 0; i < value.length; i += width) lines.push(value.slice(i, i + width).trimEnd());
  const y = lines.length - 1;
  while (lines.length < 12) lines.push("");
  return { lines, width, height: 12, x: value.length % width, y, viewers: "0" };
}

class Fixture implements Terminal {
  time = 1000;
  sender = { ...from };
  dest = { ...to };
  keys: string[] = [];
  raw = setup("codex");
  draft = "";
  delay = 0;
  notices = 0;
  count = 0;
  mutate = (_s: Screen) => {};
  afterText = () => {};
  afterEnter = () => {
    this.raw += json(row(this.dest.tool, this.draft, this.time));
  };
  now = () => this.time;
  sleep = (ms: number) => {
    this.time += ms;
    return Promise.resolve();
  };
  caller = () => Promise.resolve({ ...this.sender });
  locate = (_target: number | Endpoint) => Promise.resolve({ ...this.dest });
  read = (o: Endpoint) => Promise.resolve(transcript(o, this.raw));
  screen = (o: Endpoint) => {
    this.count++;
    const s = view(o.tool, this.draft);
    if (this.time < this.delay) s.lines[6] = "Working (18m 06s • esc to interrupt)";
    this.mutate(s);
    return Promise.resolve(s);
  };
  type = (_o: Endpoint, text?: string) => {
    this.keys.push(text ?? "Enter");
    if (text === undefined) {
      this.afterEnter();
      this.draft = "";
    } else {
      this.draft = text;
      this.afterText();
    }
    return Promise.resolve();
  };
  warn = () => {
    this.notices++;
    return Promise.resolve();
  };
}

async function exercise(fn: (f: Fixture, m: Messenger) => Promise<void>) {
  const root = await Deno.makeTempDir();
  try {
    const f = new Fixture();
    const records = new Records(root + "/state");
    await records.install(f.now());
    await fn(f, new Messenger(f, records, root + "/keys"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

for (const tool of ["claude", "codex", "agy"] as const) {
  Deno.test(
    tool + " waits nine minutes, types a wrapped literal message and confirms the original turn",
    () =>
      exercise(async (f, m) => {
        f.dest.tool = tool;
        f.raw = setup(tool);
        f.delay = 541000;
        const body = "Can I help?\r\nReply through the message command.";
        const sent = await m.send(2, body);
        assertEquals(f.keys, [labelled(from, body), "Enter"]);
        assertEquals(sent.typing, 541000);
        assertEquals(sent.enter, 541000);
        assertEquals(sent.link, { ref: tool === "agy" ? "1" : "ref1", time: 541000 });
        assertEquals(sent.outcome, "sent");
        assertEquals((await m.records.read()).deliveries, [sent]);
      }),
  );
  Deno.test(
    tool + " rejects a clipped or oversized draft and an uncertain cursor",
    () =>
      exercise(async (f, m) => {
        f.dest.tool = tool;
        f.raw = setup(tool);
        await assertRejects(() => m.send(2, "x".repeat(7900)));
        assertEquals(f.keys, []);
        const text = labelled(from, "x".repeat(200));
        const s = view(tool, text);
        assertEquals(inspect(s, tool, text), "exact");
        s.lines[0] = "";
        assert(inspect(s, tool, text) !== "exact");
        const altered = view(tool, text + " ");
        assert(inspect(altered, tool, text) !== "exact");
        assertEquals(inspect(view(tool, "half typed"), tool), "draft");
      }),
  );
  Deno.test(tool + " reconciles only a unique complete original after the boundary", async () => {
    const owner = { ...to, tool };
    const text = labelled(from, "hello");
    const raw = setup(tool) + json(row(tool, "original", 900));
    const d = {
      id: "a",
      from,
      to: owner,
      text,
      typing: 1000,
      enter: 1100,
      outcome: "pending" as const,
      boundary: await boundary(transcript(owner, raw)),
    };
    const at = (...rows: unknown[]) => reconcile(d, transcript(owner, raw + json(...rows)));
    assertEquals(
      (await at(row(tool, "stop", 1200, 2), row(tool, text, 61100, 3))).link?.time,
      61100,
    );
    assertEquals((await at(row(tool, text, 61101, 2))).link, undefined);
    assertEquals((await at(row(tool, text, 1110, 2), row(tool, text, 1120, 3))).link, undefined);
    assertEquals((await at(row(tool, "quoted " + text, 1110, 2))).link, undefined);
    await assertRejects(() => reconcile(d, transcript(owner, setup(tool))));
    assertThrows(() => transcript(owner, raw + json(row(tool, text, 1100))));
    assertThrows(() =>
      transcript(owner, raw + json({ ...row(tool, text, 1100, 2), sessionId: "other" }))
    );
  });
}

Deno.test("Claude retains sidechain rows only in the raw transcript boundary", async () => {
  const owner = { ...to, tool: "claude" as const };
  const first = row("claude", "start", 1000);
  const side = { ...row("claude", "subagent", 1001, 3), isSidechain: true };
  const second = row("claude", "continue", 1002, 2);
  const end = {
    type: "assistant",
    sessionId: owner.session,
    timestamp: iso(1003),
    isSidechain: true,
    message: { stop_reason: "end_turn" },
  };
  const t = transcript(owner, json(first, side, second, end));
  assertEquals(t.turns.map(({ text, index }) => [text, index]), [["start", 0], ["continue", 2]]);
  assertEquals(t.completed, undefined);
  assertEquals(await boundary(t, 2), await boundary(transcript(owner, json(first, side))));
  assertThrows(() => transcript(owner, json(side, end)), Error, "Foreign transcript");
  assertThrows(() => transcript(owner, json(first, { ...side, sessionId: "other" })));
  assertThrows(() => transcript(to, setup("codex") + json(side)));
});

Deno.test("queued Claude input excludes task notifications and metadata; Codex skips setup text", () => {
  const input = row("claude", "ignore", 1001);
  const queued = {
    ...row("claude", "", 1002, 2),
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "prompt",
      prompt: "hello",
      origin: { kind: "human" },
    },
  };
  const raw = json({ ...input, origin: { kind: "task-notification" } }, queued, {
    ...row("claude", "meta", 1003, 3),
    isMeta: true,
  });
  assertEquals(transcript({ ...to, tool: "claude" }, raw).turns, [{
    ref: "ref2",
    text: "hello",
    time: 1002,
    index: 1,
  }]);
  const setupRow = row("codex", "setup", 1001);
  const block = {
    ...setupRow,
    payload: {
      ...setupRow.payload,
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["agents_md.instructions"],
      },
    },
  };
  assertEquals(
    transcript(to, setup("codex") + json(block, row("codex", "hi", 1002, 2))).turns.map((t) =>
      t.text
    ),
    ["hi"],
  );
});

Deno.test("busy timeout never takes the keyboard or writes a reservation", () =>
  exercise(async (f, m) => {
    f.delay = 999999;
    await assertRejects(() => m.send(2, "Hi"), Error, "busy");
    assertEquals(f.time, 601000);
    assertEquals(f.keys, []);
    assertEquals((await m.records.read()).deliveries, []);
  }));

Deno.test("prompt or menu always wins over busy text and empty marker", () => {
  for (
    const text of [
      "Do you want to proceed? esc to cancel",
      "Press enter to confirm or esc to cancel",
      "tab Amend",
      "enter Confirm",
    ]
  ) {
    const s = view("claude");
    s.lines[3] = text;
    assertEquals(inspect(s, "claude"), "prompt");
  }
  const s = view("agy");
  s.lines[0] = "$";
  assertEquals(inspect(s, "agy"), "unknown");
});

Deno.test("old conversation text cannot mask an idle composer or a current prompt", () => {
  const s = view("codex");
  s.y = 8;
  s.lines[0] = "The tool asked (y/n) or choose one.";
  s.lines[4] = "Working (usage limit, esc to interrupt)";
  s.lines[8] = "›";
  assertEquals(inspect(s, "codex"), "empty");
  s.lines[6] = "Working (2s • esc to interrupt)";
  assertEquals(inspect(s, "codex"), "busy");
  s.lines[9] = "Press enter to confirm";
  assertEquals(inspect(s, "codex"), "prompt");
  s.lines[9] = "";
  s.cursorVisible = false;
  assertEquals(inspect(s, "codex"), "prompt");
});

Deno.test("a delayed empty box and prefix can settle into the exact draft before Enter", () =>
  exercise(async (f, m) => {
    f.afterText = () => {
      f.mutate = (s) => {
        if (f.time === 1000) Object.assign(s, view("codex"));
        if (f.time === 1025) Object.assign(s, view("codex", f.draft.slice(0, 8)));
      };
    };
    await m.send(2, "hello");
    assertEquals(f.time, 1050);
    assertEquals(f.keys, [labelled(from, "hello"), "Enter"]);
  }));

for (
  const danger of ["timeout", "prompt", "session", "transcript", "viewer", "size", "draft", "busy"]
) {
  Deno.test(
    "redraw aborts on " + danger + " without a second typing attempt",
    () =>
      exercise(async (f, m) => {
        f.afterText = () => {
          f.mutate = (s) => {
            if (f.time === 1000 || danger === "timeout") {
              Object.assign(s, view("codex"));
              if (danger === "session") f.dest.pid++;
              if (danger === "transcript") f.raw += json(row("codex", "another turn", f.time));
            } else {
              if (danger === "viewer") s.viewers = "2";
              if (danger === "size") s.width++;
              if (danger === "prompt") s.lines[1] = "Allow once";
              if (danger === "busy") s.lines[1] = "esc to cancel";
              if (danger === "draft") s.lines[0] = "› changed";
            }
          };
        };
        await assertRejects(() => m.send(2, "hello"), Error, "Enter withheld");
        assertEquals(f.time, danger === "timeout" ? 1500 : 1025);
        assertEquals(f.keys, [labelled(from, "hello")]);
        assertEquals((await m.records.read()).deliveries[0].outcome, "typed, not entered");
      }),
  );
}

Deno.test("prompt after reservation before first key proves no input", () =>
  exercise(async (f, m) => {
    f.mutate = (s) => {
      if (f.count === 3) s.lines[1] = "enter Confirm";
    };
    await assertRejects(() => m.send(2, "hi"));
    assertEquals(f.keys, []);
    assertEquals((await m.records.read()).deliveries[0].outcome, "not typed");
  }));

for (
  const change of [
    "prompt",
    "viewer",
    "resize",
    "changed text",
    "paste",
    "extra line",
    "identity",
    "sender tab",
  ]
) {
  Deno.test(
    change + " before Enter withholds it and keeps the evidence",
    () =>
      exercise(async (f, m) => {
        f.afterText = () => {
          if (change === "identity") f.dest.session = "replaced";
          if (change === "sender tab") f.sender.tab++;
          f.mutate = (s) => {
            if (change === "prompt") s.lines[1] = "enter Confirm";
            if (change === "viewer") s.viewers = "1";
            if (change === "resize") s.width++;
            if (change === "changed text") s.lines[0] += " ";
            if (change === "extra line") s.lines[s.y + 1] = "unsent addition";
            if (change === "paste") s.lines[0] = "› [Pasted text]";
          };
        };
        await assertRejects(() => m.send(2, "hello"), Error, "Enter withheld");
        assertEquals(f.keys.length, 1);
        assertEquals(f.notices, change === "prompt" ? 1 : 0);
        assertEquals((await m.records.read()).deliveries[0].outcome, "typed, not entered");
      }),
  );
}

Deno.test("missing initial save, failed Enter save and failed final outcome never retry", async () => {
  for (const fail of [1, 2, 3]) {
    await exercise(async (f, m) => {
      const save = m.records.update.bind(m.records);
      let calls = 0;
      m.records.update = (edit, now) =>
        ++calls === fail ? Promise.reject(new Error("disk")) : save(edit, now);
      await assertRejects(() => m.send(2, "hello"));
      assertEquals(f.keys.length, fail - 1);
      const [record] = (await m.records.read()).deliveries;
      assertEquals(record?.outcome, [undefined, "typed, not entered", "pending"][fail - 1]);
    });
  }
});

Deno.test("unconfirmed Enter holds until a delayed update settles that ID", () =>
  exercise(async (f, m) => {
    const original = f.afterEnter;
    f.afterEnter = () => {};
    await assertRejects(() => m.send(2, "Hello"), Error, "Uncertain");
    f.time += 120000;
    await assertRejects(() => m.send(2, "next"), Error, "uncertain");
    assertEquals(f.keys.length, 2);
    const [pending] = (await m.records.read()).deliveries;
    f.raw += json(row("codex", pending.text, pending.enter! + 100));
    f.afterEnter = original;
    f.mutate = (s) => {
      s.lines[0] = "› draft";
    };
    await assertRejects(() => m.send(2, "next"), Error, "typing");
    const [resolved] = (await m.records.read()).deliveries;
    assertEquals(resolved.id, pending.id);
    assertEquals(resolved.outcome, "sent");
    assertEquals(f.keys.length, 2);
  }));

Deno.test("an agent cannot acquire a phone lock; two senders cannot interleave", () =>
  exercise(async (f, m) => {
    {
      using _phone = inputLock(m.lockDir, to);
      await assertRejects(() => m.send(2, "Hello"), Error, "busy");
      assertEquals(f.keys, []);
    }
    // Race the two senders at the empty input box. Otherwise one can finish its
    // entire delivery while the other is still reading the list of reservations.
    const ready = Promise.withResolvers<void>();
    const read = f.read;
    let arrivals = 0;
    f.read = async (owner) => {
      if (++arrivals === 2) ready.resolve();
      await ready.promise;
      return read(owner);
    };
    const results = await Promise.allSettled([m.send(2, "one"), m.send(2, "two")]);
    assertEquals(results.filter((r) => r.status === "fulfilled").length, 1);
    assertEquals(results.filter((r) => r.status === "rejected" && /busy/.test(r.reason)).length, 1);
    assertEquals(f.keys.length, 2);
  }));

Deno.test("reply address follows the original identity after renumbering and refuses replacement", () =>
  exercise(async (f, m) => {
    const sent = await m.send(2, "hello in tab 9");
    const sourceRaw = f.raw;
    f.sender = { ...to };
    f.dest = { ...from, tab: 7 };
    f.read = (o) => Promise.resolve(transcript(o, o.session === "dest" ? sourceRaw : f.raw));
    f.raw = "";
    f.afterEnter = () => {
      f.raw = json({ ...row("claude", f.draft, f.time), sessionId: "source" });
    };
    const reply = await m.send("reply", "ack");
    assertEquals(reply.to.tab, 7);
    assertEquals(reply.to.session, sent.from.session);
    f.dest.session = "new";
    await assertRejects(() => m.send("reply", "again"), Error, "changed");
    assertEquals(f.keys.length, 4);
  }));

Deno.test("strict message arguments never let a reply override its address", () => {
  assertEquals(argumentsForMessage(["--reply", "--body-file", "x"]), {
    target: "reply",
    file: "x",
  });
  for (
    const args of [
      ["--reply", "--to", "3", "--body-file", "x"],
      ["--to", "-1", "--body-file", "x"],
      ["--to", "2", "--body-file", "x", "--reply"],
    ]
  ) assertThrows(() => argumentsForMessage(args));
});

Deno.test("a stale snapshot cannot clear a possible draft; a completed independent turn can", () =>
  exercise(async (f, m) => {
    f.afterText = () => {
      throw new Error("lost writer");
    };
    await assertRejects(() => m.send(2, "Hello"), Error, "uncertain");
    f.time += 120000;
    f.draft = "";
    await assertRejects(() => m.send(2, "Again"), Error, "uncertain");
    assertEquals(f.keys.length, 1);
    f.raw += json(row("codex", "independent request", f.time));
    await assertRejects(() => m.send(2, "Again"), Error, "uncertain");
    f.raw += json({
      type: "event_msg",
      timestamp: iso(f.time + 10),
      payload: { type: "task_complete" },
    });
    f.time += 20;
    f.afterText = () => {};
    f.afterEnter = () => {
      f.raw += json(row("codex", f.draft, f.time, 2));
    };
    await m.send(2, "Again");
    const [original, next] = (await m.records.read()).deliveries;
    assertEquals(original.released, { ref: "ref1", time: 121000 });
    assertEquals(original.outcome, "pending");
    assertEquals(next.outcome, "sent");
    assertEquals(f.keys.length, 3);
  }));

Deno.test("changed recipient after Enter leaves the original unresolved", () =>
  exercise(async (f, m) => {
    const submit = f.afterEnter;
    f.afterEnter = () => {
      submit();
      f.dest.session = "replaced";
    };
    await assertRejects(() => m.send(2, "Hi"), Error, "Uncertain");
    const [pending] = (await m.records.read()).deliveries;
    assertEquals(pending.to.session, "dest");
    assertEquals(pending.outcome, "pending");
    assertEquals(pending.link, undefined);
  }));

Deno.test("a reply requires a linked current input and refuses a later quote", () =>
  exercise(async (f, m) => {
    await assertRejects(() => m.send("reply", "hi"), Error, "reply address");
    const sent = await m.send(2, "hi");
    f.raw += json(row("codex", "quote " + sent.text, 1010, 2));
    f.sender = { ...to };
    f.dest = { ...from };
    await assertRejects(() => m.send("reply", "reply"), Error, "reply address");
    assertEquals(f.keys.length, 2);
  }));

Deno.test("a changed transcript after the save prevents all keys", () =>
  exercise(async (f, m) => {
    const update = m.records.update.bind(m.records);
    m.records.update = async (edit, now) => {
      await update(edit, now);
      f.raw += json(row("codex", "stop", now));
    };
    await assertRejects(() => m.send(2, "Hi"), Error, "before typing");
    assertEquals(f.keys, []);
    assertEquals((await m.records.read()).deliveries[0].outcome, "not typed");
  }));

Deno.test("a second sender holding neither lock cannot claim an unresolved delivery", () =>
  exercise(async (f, m) => {
    f.afterEnter = () => {};
    await assertRejects(() => m.send(2, "one"));
    f.sender = { ...from, session: "other", pane: 7, tab: 6 };
    await assertRejects(() => m.send(2, "two"), Error, "uncertain");
    assertEquals(f.keys.length, 2);
    assertEquals((await m.records.read()).deliveries.length, 1);
  }));

Deno.test("a cancelled Enter needs fresh evidence of clearance, even with an empty box", () =>
  exercise(async (f, m) => {
    f.raw += json(row("codex", "earlier", 900));
    f.afterText = () => {
      f.draft += " changed";
    };
    await assertRejects(() => m.send(2, "Hi"), Error, "withheld");
    f.draft = "";
    await assertRejects(() => m.send(2, "next"), Error, "uncertain");
    f.time += 100;
    f.raw += json({
      type: "event_msg",
      timestamp: iso(f.time),
      payload: { type: "task_complete" },
    });
    f.afterText = () => {};
    f.afterEnter = () => {
      f.raw += json(row("codex", f.draft, f.time, 2));
    };
    await m.send(2, "next");
    const [original, next] = (await m.records.read()).deliveries;
    assertEquals(original.released, "cleared");
    assertEquals(next.outcome, "sent");
    assertEquals(f.keys.length, 3);
  }));

Deno.test("a verified new owner releases the pane but keeps uncertain history", () =>
  exercise(async (f, m) => {
    f.afterEnter = () => {};
    await assertRejects(() => m.send(2, "old"), Error, "Uncertain");
    f.dest = { ...f.dest, session: "replacement", pid: 456, start: "77" };
    f.raw = setup("codex").replace("dest", "replacement");
    f.afterEnter = () => {
      f.raw += json(row("codex", f.draft, f.time));
    };
    await m.send(2, "new");
    const [first, second] = (await m.records.read()).deliveries;
    assertEquals(first.released, "closed");
    assertEquals(first.outcome, "pending");
    assertEquals(second.to.session, "replacement");
    assertEquals(second.outcome, "sent");
  }));

Deno.test("Codex word-wrapped drafts with two-space indent and hidden shortcut hints submit cleanly", () =>
  exercise(async (f, m) => {
    const width = 60;
    const renderCodex = (text: string): Screen => {
      const lines: string[] = [];
      if (!text) {
        lines.push("› ");
      } else {
        const words = text.split(" ");
        let current = "› ";
        for (const word of words) {
          const sep = current.length > 2 ? " " : "";
          if (current.length > 2 && current.length + sep.length + word.length > width) {
            lines.push(current);
            current = "  " + word;
          } else {
            current += sep + word;
          }
        }
        lines.push(current);
      }
      const y = lines.length - 1;
      const x = lines[y].length;
      lines.push("");
      lines.push("  GPT-6.3 Astra high · ~ · Main [default]");
      lines.push(
        text
          ? "                                      ⚠ 1 warning"
          : "  ← for agents · ? for shortcuts      ⚠ 1 warning",
      );
      while (lines.length < 12) lines.push("");
      return { lines, width, height: 12, x, y, viewers: "0" };
    };
    f.screen = () => Promise.resolve(renderCodex(f.draft));
    const body = "Please review this pull request when you have a free turn.";
    const sent = await m.send(2, body);
    assertEquals(sent.outcome, "sent");
    assertEquals(f.keys, [labelled(from, body), "Enter"]);

    // Early line break (not a viewport wrap) or missing 2-space indent is still rejected.
    const full = labelled(from, "short words here");
    const earlyBreak: Screen = {
      lines: [
        "› " + full.slice(0, 20),
        "  " + full.slice(21),
        ...Array(10).fill(""),
      ],
      width: 110,
      height: 12,
      x: 2 + full.slice(21).length,
      y: 1,
      viewers: "0",
    };
    assertEquals(inspect(earlyBreak, "codex", full), "draft");
    const wrapped = renderCodex(labelled(from, body));
    wrapped.lines[1] = wrapped.lines[1].slice(2);
    assertEquals(inspect(wrapped, "codex", labelled(from, body)), "draft");
  }));

Deno.test("Codex withholds Enter on ambiguous full-width wrap boundaries that can hide a space", () =>
  exercise(async (f, m) => {
    const width = 60;
    const withSpace = labelled(from, "a".repeat(58) + " xyz");
    const withoutSpace = labelled(from, "a".repeat(58) + "xyz");
    const capture: Screen = {
      lines: [
        "› [Message from claude in tab 4, not Josh]",
        "  " + "a".repeat(58),
        "  xyz [End of message from claude in tab 4, not Josh]",
        "",
        "  GPT-6.3 Astra high · ~ · Main [default]",
        "                                      ⚠ 1 warning",
        ...Array(6).fill(""),
      ],
      width,
      height: 12,
      x: 53,
      y: 2,
      viewers: "0",
    };
    assert(inspect(capture, "codex", withSpace) !== "exact");
    assert(inspect(capture, "codex", withoutSpace) !== "exact");

    const idle: Screen = {
      lines: [
        "› ",
        "",
        "  GPT-6.3 Astra high · ~ · Main [default]",
        "  ← for agents · ? for shortcuts      ⚠ 1 warning",
        ...Array(8).fill(""),
      ],
      width,
      height: 12,
      x: 2,
      y: 0,
      viewers: "0",
    };
    f.screen = () => Promise.resolve(f.draft ? capture : idle);
    await assertRejects(() => m.send(2, "a".repeat(58) + " xyz"), Error, "Enter withheld");
    assertEquals(f.keys, [withSpace]);
  }));

Deno.test("Codex allows only the original shortcut hint to disappear and rejects added hint-shaped lines", () =>
  exercise(async (f, m) => {
    const idleNoWarning: Screen = {
      lines: [
        "› ",
        "",
        "  GPT-6.3 Astra high · ~ · Main [default]",
        "  ← for agents · ? for shortcuts",
        ...Array(8).fill(""),
      ],
      width: 110,
      height: 12,
      x: 2,
      y: 0,
      viewers: "0",
    };
    const typedNoWarning = (text: string): Screen => ({
      lines: [
        "› " + text,
        "",
        "  GPT-6.3 Astra high · ~ · Main [default]",
        "",
        ...Array(8).fill(""),
      ],
      width: 110,
      height: 12,
      x: 2 + text.length,
      y: 0,
      viewers: "0",
    });
    assert(sameFooter(idleNoWarning, typedNoWarning("hi"), "codex"));

    // An extra hint-shaped line inserted immediately below the cursor must be rejected.
    const addedHintLine = (text: string): Screen => ({
      lines: [
        "› " + text,
        "  ? for shortcuts",
        "  GPT-6.3 Astra high · ~ · Main [default]",
        "  ← for agents · ? for shortcuts",
        ...Array(8).fill(""),
      ],
      width: 110,
      height: 12,
      x: 2 + text.length,
      y: 0,
      viewers: "0",
    });
    assertEquals(sameFooter(idleNoWarning, addedHintLine("hi"), "codex"), false);

    // Genuine hint disappearance (without warning) still submits cleanly.
    f.screen = () => Promise.resolve(f.draft ? typedNoWarning(f.draft) : idleNoWarning);
    const sent = await m.send(2, "ok");
    assertEquals(sent.outcome, "sent");
    assertEquals(f.keys, [labelled(from, "ok"), "Enter"]);

    // Inserted hint-shaped line below the cursor withholds Enter.
    f.keys = [];
    f.screen = () => Promise.resolve(f.draft ? addedHintLine(f.draft) : idleNoWarning);
    await assertRejects(() => m.send(2, "stop"), Error, "Enter withheld");
    assertEquals(f.keys, [labelled(from, "stop")]);
  }));

Deno.test("Codex preflight fits() accounts for word-wrapping and repeated spaces before typing", () =>
  exercise(async (f, m) => {
    const longWords = Array(13).fill("a".repeat(31)).join(" ");
    const doubleSpacedWords = Array(13).fill("a".repeat(31)).join("  ");
    const manySpaces = "a" + " ".repeat(1000) + "b";
    const wrappedSpaces = "a" + " ".repeat(500) + "b";
    const idle: Screen = {
      lines: [
        "",
        "",
        "› ",
        ...Array(9).fill(""),
      ],
      width: 60,
      height: 12,
      x: 2,
      y: 2,
      viewers: "0",
    };
    assertEquals(fits(idle, longWords, "codex"), false);
    assertEquals(fits(idle, labelled(from, longWords), "codex"), false);
    assertEquals(fits(idle, labelled(from, doubleSpacedWords), "codex"), false);
    assertEquals(fits(idle, labelled(from, manySpaces), "codex"), false);
    assertEquals(fits(idle, labelled(from, wrappedSpaces), "codex"), false);
    f.screen = () => Promise.resolve(idle);
    await assertRejects(() => m.send(2, longWords), Error, "sufficient size");
    await assertRejects(() => m.send(2, doubleSpacedWords), Error, "sufficient size");
    await assertRejects(() => m.send(2, manySpaces), Error, "sufficient size");
    await assertRejects(() => m.send(2, wrappedSpaces), Error, "sufficient size");
    assertEquals(f.keys, []);
  }));

Deno.test("the command rejects invalid UTF-8 before looking for a terminal", async () => {
  const root = await Deno.makeTempDir();
  try {
    const path = root + "/body";
    await Deno.writeFile(path, new Uint8Array([0xc3, 0x28]));
    const command = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read=" + root,
        "src/agent-message/cli.ts",
        "--to",
        "2",
        "--body-file",
        path,
      ],
      clearEnv: true,
      env: {
        HOME: root,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? Deno.env.get("HOME") + "/.cache/deno",
      },
      stdin: "null",
    }).output();
    assertEquals(command.code, 1);
    assertEquals(
      new TextDecoder().decode(command.stderr).trim(),
      "Cannot read a valid UTF-8 message",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
