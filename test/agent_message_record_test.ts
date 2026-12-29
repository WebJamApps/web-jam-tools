import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { type Delivery, labelled, normalize, Records } from "../src/agent-message/record.ts";

export function attempt(n = 1): Delivery {
  const from = {
    tool: "claude" as const,
    session: "source",
    server: 10,
    pane: 1,
    tab: 4,
    pid: 20,
    start: "123",
    tty: "/dev/pts/5",
  };
  return {
    id: "id-" + n,
    from,
    to: { ...from, session: "dest-" + n, pane: 1 + n },
    boundary: { count: 0, digest: "0".repeat(64) },
    text: labelled(from, "Hello"),
    typing: 100,
    outcome: "pending",
  };
}

Deno.test("labels preserve spaces and normalize only line breaks", () => {
  for (const br of ["\n", "\r", "\r\n", "\u0085", "\u2028", "\u2029"]) {
    assertEquals(normalize("a" + br + "b"), "a b");
  }
  assertEquals(
    labelled(attempt().from, " Hi  "),
    "[Message from claude in tab 4, not Josh]  Hi   [End of message from claude in tab 4, not Josh]",
  );
  for (
    const input of [
      "",
      " \r\n",
      "\t",
      "\x1b",
      "\x03",
      "\x7f",
      "\u202e",
      "\u2066",
      "[Message from x",
      "[End of message from x",
      "x".repeat(8000),
    ]
  ) {
    assertThrows(() => labelled(attempt().from, " " + input));
  }
});

Deno.test("concurrent record updates preserve attempts and prune only completed units past 30 days", async () => {
  const dir = await Deno.makeTempDir();
  const records = new Records(dir + "/messages");
  try {
    await records.install(0);
    const completed = {
      ...attempt(),
      enter: 200,
      link: { ref: "ref", time: 210 },
      outcome: "sent" as const,
    };
    await Promise.all(
      [completed, attempt(2), attempt(3)].map((d) =>
        records.update((list) => list.deliveries.push(d), 300)
      ),
    );
    const then = 30 * 86400000 + 210;
    await records.update(() => {}, then);
    assertEquals((await records.read()).deliveries.length, 3);
    await records.update(() => {}, then + 1);
    const list = await records.read();
    assertEquals(list.deliveries.length, 2);
    assertEquals(list.coverageStart, 60201);
    await records.update(
      (l) => l.deliveries.push({ ...completed, link: { time: 72000, ref: "later" } }),
      then + 73000,
    );
    assertEquals((await records.read()).coverageStart, 72001);
    await assertRejects(() => records.update((l) => l.deliveries.push(attempt(2)), then));
    assertEquals(await records.read(), { ...list, coverageStart: 72001 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
