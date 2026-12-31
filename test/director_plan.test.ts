import { assertEquals, assertThrows } from "@std/assert";
import { type DirectorIssue, discover, type IssueRef } from "../src/director/discovery.ts";
import { type PlanChoice, planDiscovery } from "../src/director/plan.ts";
import { DIRECTOR_TERMINAL_LIMIT } from "../src/director/terminal_capacity.ts";

const repo = "WebJamApps/example";
const key = (n: number) => `${repo.toLowerCase()}#${n}`;
const ref = (number: number): IssueRef => ({ repo, number });
const issue = (number: number): DirectorIssue => ({
  ref: ref(number),
  title: `Issue ${number}`,
  body: "",
  state: "open",
  epic: number === 1,
  priority: null,
  labels: number === 6 ? ["Josh"] : ["Terra"],
});
const choice: PlanChoice = {
  worker: "Terra",
  tool: "codex",
  effort: "high",
  allowance: "codex",
  reviewer: "Astra",
  eligible: true,
  reviewerEligible: true,
  workerAvailable: true,
  reviewerAvailable: true,
  minutes: 10,
  uncertain: true,
};

Deno.test("plan shares a prerequisite, limits reviewers and retains manual work", async () => {
  const items = [1, 2, 3, 4, 5, 6].map(issue);
  let blockerOpen = true;
  const source = {
    issue: (value: IssueRef) => Promise.resolve(items[value.number - 1]),
    children: (value: IssueRef) => Promise.resolve(value.number === 1 ? [2, 3, 4, 6].map(ref) : []),
    blockers: (value: IssueRef) =>
      Promise.resolve(blockerOpen && [2, 3, 4].includes(value.number) ? [ref(5)] : []),
    openIssues: () => Promise.resolve([]),
    openEpics: () => Promise.resolve([]),
  };
  const discoverRun = () =>
    discover(
      source,
      { kind: "epic", ref: ref(1) },
      () => Promise.resolve(true),
      () => Promise.resolve(true),
    );
  const choices = Object.fromEntries([2, 3, 4, 5, 6].map((n) => [key(n), [choice]]));
  const contributors = Object.fromEntries([2, 3, 4, 5, 6].map((n) => [key(n), []]));
  const input = {
    places: 2,
    active: [],
    manual: [],
    choices,
    contributors,
    reviewerSlots: { Astra: 1 },
  };
  const initial = planDiscovery(await discoverRun(), input);
  assertEquals(initial.filter((item) => item.status === "candidate").map((item) => item.key), [
    key(5),
  ]);
  assertEquals(initial.find((item) => item.key === key(5))?.sharedBy, 3);
  assertEquals(initial.find((item) => item.key === key(6))?.status, "manual");
  assertEquals(initial.find((item) => item.key === key(6))?.manualPending, true);
  blockerOpen = false;
  const unblocked = await discoverRun();
  const limited = planDiscovery(unblocked, input);
  assertEquals(limited.filter((item) => item.status === "candidate").length, 1);
  assertEquals(
    limited.filter((item) => item.reason === "Waiting for an independent reviewer").length,
    2,
  );
  const changed = planDiscovery(unblocked, {
    ...input,
    reviewerSlots: { Astra: 2 },
    contributors: { ...contributors, [key(2)]: ["Astra"] },
  });
  assertEquals(changed.find((item) => item.key === key(2))?.status, "waiting");
  assertEquals(changed.filter((item) => item.status === "candidate").length, 2);
});

Deno.test("a flexible task yields a scarce reviewer to an otherwise blocked task", () => {
  const tasks = [issue(2), issue(3)];
  const snapshot = {
    selected: tasks,
    issues: tasks,
    children: [],
    dependencies: [],
    dependencyClear: tasks,
    cycles: [],
    unverified: [],
    selectedComplete: false,
  };
  const plan = planDiscovery(snapshot, {
    places: 2,
    active: [],
    manual: [],
    contributors: { [key(2)]: [], [key(3)]: [] },
    reviewerSlots: { Astra: 1, Neon: 1 },
    choices: {
      [key(2)]: [{ ...choice, minutes: 30 }, { ...choice, reviewer: "Neon", minutes: 31 }],
      [key(3)]: [{ ...choice, minutes: 28 }],
    },
  });
  assertEquals(plan.filter((item) => item.status === "candidate").length, 2);
  assertEquals(plan.find((item) => item.key === key(2))?.choice?.reviewer, "Neon");
  assertEquals(plan.find((item) => item.key === key(3))?.choice?.reviewer, "Astra");
});

Deno.test("planning retains the selected Sonnet tool, allowance and effort", () => {
  const task = issue(2);
  const snapshot = {
    selected: [task],
    issues: [task],
    children: [],
    dependencies: [],
    dependencyClear: [task],
    cycles: [],
    unverified: [],
    selectedComplete: false,
  };
  const agy: PlanChoice = {
    ...choice,
    worker: "claude-sonnet-5-5-high",
    tool: "agy",
    effort: "high",
    allowance: "agy-claude-gpt",
  };
  const claude: PlanChoice = {
    ...choice,
    worker: "claude-sonnet-5-6",
    tool: "claude-code",
    effort: "high",
    allowance: "claude-code",
  };
  const input = {
    places: 1,
    active: [],
    manual: [],
    contributors: { [key(2)]: [] },
    reviewerSlots: { Astra: 1 },
    choices: { [key(2)]: [agy, { ...claude, workerAvailable: false }] },
  };
  assertEquals(planDiscovery(snapshot, input)[0].choice, agy);
  input.choices[key(2)] = [{ ...agy, workerAvailable: false }, claude];
  assertEquals(planDiscovery(snapshot, input)[0].choice, claude);
  input.choices[key(2)] = [{ ...agy, allowance: "claude-code" }];
  assertEquals(planDiscovery(snapshot, input)[0].status, "waiting");
  for (
    const held of [
      { ...agy, worker: "claude-opus-5-5-high" },
      { ...choice, worker: "Sol" },
      { ...choice, worker: "gpt-6.2-sol" },
    ]
  ) {
    input.choices[key(2)] = [{ ...held, minutes: 1 }, agy];
    assertEquals(planDiscovery(snapshot, input)[0].choice, agy);
    input.choices[key(2)] = [{ ...agy, reviewer: held.worker }];
    assertEquals(
      planDiscovery(snapshot, {
        ...input,
        reviewerSlots: { [held.worker]: 1 },
      })[0].choice,
      undefined,
    );
  }
  for (const worker of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"]) {
    input.choices[key(2)] = [{ ...claude, worker }];
    assertEquals(planDiscovery(snapshot, input)[0].status, "waiting");
  }
});

Deno.test("a post-merge Josh step does not prevent its coding work from being planned", () => {
  const task = {
    ...issue(2),
    labels: ["Josh", "Terra"],
    body:
      "## Acceptance criteria\n- [ ] Implement the change.\n- [ ] After merge, verify on the laptop.\n  1. Run the installer.\n",
  };
  const snapshot = {
    selected: [task],
    issues: [task],
    children: [],
    dependencies: [],
    dependencyClear: [task],
    cycles: [],
    unverified: [],
    selectedComplete: false,
  };
  const evidence = {
    places: 1,
    active: [],
    manual: [],
    contributors: { [key(2)]: [] },
    reviewerSlots: { Astra: 1 },
    choices: { [key(2)]: [choice] },
  };
  assertEquals(planDiscovery(snapshot, evidence)[0].status, "candidate");
  assertEquals(planDiscovery(snapshot, evidence)[0].manualPending, true);
  assertEquals(planDiscovery(snapshot, { ...evidence, manual: [key(2)] })[0].status, "manual");
});

Deno.test("planned work shares one allowance whichever role draws on it", () => {
  const tasks = [issue(2), issue(3)];
  const plan = (gemini: number, second: PlanChoice[]) =>
    planDiscovery({
      selected: tasks,
      issues: tasks,
      children: [],
      dependencies: [],
      dependencyClear: tasks,
      cycles: [],
      unverified: [],
      selectedComplete: false,
    }, {
      places: 2,
      active: [],
      manual: [],
      contributors: { [key(2)]: [], [key(3)]: [] },
      reviewerSlots: { Neon: 3, Astra: 3, "gemini-4-carbon-high": 3 },
      allowanceSlots: { "agy-gemini": gemini },
      choices: { [key(2)]: [{ ...choice, reviewer: "Neon", minutes: 30 }], [key(3)]: second },
    }).map((item) => item.status === "candidate" ? item.choice?.reviewer : item.reason);
  const carbon = { ...choice, reviewer: "gemini-4-carbon-high" };
  const waits = "Waiting for allowance that other planned work needs";
  // Two reviewers on Gemini are two draws on it, even though each has places of its own.
  assertEquals(plan(1, [carbon]), ["Neon", waits]);
  assertEquals(plan(2, [carbon]), ["Neon", "gemini-4-carbon-high"]);
  // A second choice on another allowance lets both go on.
  assertEquals(plan(1, [carbon, { ...choice, minutes: 11 }]), ["Neon", "Astra"]);
});

Deno.test("model slugs and display labels do not create independent reviewers", () => {
  const task = issue(2);
  const snapshot = {
    selected: [task],
    issues: [task],
    children: [],
    dependencies: [],
    dependencyClear: [task],
    cycles: [],
    unverified: [],
    selectedComplete: false,
  };
  const result = planDiscovery(snapshot, {
    places: 1,
    active: [],
    manual: [],
    contributors: { [key(2)]: [] },
    reviewerSlots: { Astra: 1 },
    choices: { [key(2)]: [{ ...choice, worker: "gpt-6.3-astra", reviewer: "Astra" }] },
  });
  assertEquals(result[0].status, "waiting");
});

Deno.test("Counting live work in a terminal: admits 3 of 4, rejects >limit, and does not deduct active claims twice", () => {
  assertEquals(DIRECTOR_TERMINAL_LIMIT, 3);
  const tasks = [2, 3, 4, 5].map(issue);
  const snapshot = {
    selected: tasks,
    issues: tasks,
    children: [],
    dependencies: [],
    dependencyClear: tasks,
    cycles: [],
    unverified: [],
    selectedComplete: false,
  };
  const choices = Object.fromEntries(
    [2, 3, 4, 5].map((n, idx) => [key(n), [{ ...choice, minutes: 40 - idx * 5 }]]),
  );
  const contributors = Object.fromEntries([2, 3, 4, 5].map((n) => [key(n), []]));

  // Reject values above the shared Director limit (3).
  assertThrows(
    () =>
      planDiscovery(snapshot, {
        places: DIRECTOR_TERMINAL_LIMIT + 1,
        active: [],
        manual: [],
        contributors,
        reviewerSlots: { Astra: 3 },
        choices,
      }),
    Error,
    "Planning evidence",
  );

  // Starting from an empty terminal with enough reviewer capacity: admit 3 and queue the 4th.
  const full = planDiscovery(snapshot, {
    places: 3,
    active: [],
    manual: [],
    contributors,
    reviewerSlots: { Astra: 3 },
    choices,
  });
  assertEquals(full.filter((item) => item.status === "candidate").map((item) => item.key), [
    key(2),
    key(3),
    key(4),
  ]);
  assertEquals(full.find((item) => item.key === key(5))?.status, "waiting");
  assertEquals(full.find((item) => item.key === key(5))?.reason, "Waiting for an available place");

  // Reviewer capacity for just 1 job: others wait for an independent reviewer even with places free.
  const oneReviewer = planDiscovery(snapshot, {
    places: 3,
    active: [],
    manual: [],
    contributors,
    reviewerSlots: { Astra: 1 },
    choices,
  });
  assertEquals(oneReviewer.filter((item) => item.status === "candidate").map((item) => item.key), [
    key(2),
  ]);
  assertEquals(
    oneReviewer.filter((item) => item.reason === "Waiting for an independent reviewer").length,
    3,
  );

  // An open prerequisite or existing branch in `active` stays protected without deducting a place.
  const withOpenPrereq = planDiscovery({
    ...snapshot,
    dependencies: [{ issue: ref(5), blockedBy: ref(2) }],
    dependencyClear: [tasks[0], tasks[1], tasks[2]],
  }, {
    places: 2,
    active: [key(2)],
    manual: [],
    contributors,
    reviewerSlots: { Astra: 3 },
    choices,
    ownedByOtherRun: { [key(2)]: "other-run-1" },
  });
  assertEquals(withOpenPrereq.find((item) => item.key === key(2))?.status, "active");
  assertEquals(withOpenPrereq.find((item) => item.key === key(2))?.ownedByRun, "other-run-1");
  assertEquals(
    withOpenPrereq.filter((item) => item.status === "candidate").map((item) => item.key),
    [key(3), key(4)],
  );
  assertEquals(withOpenPrereq.find((item) => item.key === key(5))?.blockedBy, [key(2)]);
});

Deno.test("operational blockers share one upstream task with all reasons, hold cycles while running independent work, and honor manual tasks", async () => {
  const orgA = (number: number): IssueRef => ({ repo: "org/a", number });
  const orgB = (number: number): IssueRef => ({ repo: "org/b", number });
  const mkIssue = (refVal: IssueRef, labels: string[] = ["Terra"]): DirectorIssue => ({
    ref: refVal,
    title: `Issue ${refVal.number}`,
    body: "",
    state: "open",
    epic: refVal.number === 1,
    priority: null,
    labels,
  });

  // 1. {"waits":[[11,17],[12,17],[17,18]]} + equal issue numbers across repos + independent task.
  const items = [
    mkIssue(orgA(1), []),
    mkIssue(orgA(11)),
    mkIssue(orgA(12)),
    mkIssue(orgA(13)),
    mkIssue(orgA(17)),
    mkIssue(orgB(17)),
    mkIssue(orgB(18)),
  ];
  const source = {
    issue: (r: IssueRef) => {
      const found = items.find((item) =>
        `${item.ref.repo}#${item.ref.number}` === `${r.repo}#${r.number}`
      );
      if (!found) return Promise.reject(new Error("missing"));
      return Promise.resolve(found);
    },
    children: (r: IssueRef) =>
      Promise.resolve(r.number === 1 ? [orgA(11), orgA(12), orgA(13), orgA(17)] : []),
    blockers: (r: IssueRef) =>
      Promise.resolve(r.repo === "org/b" && r.number === 17 ? [orgB(18)] : []),
    openIssues: () => Promise.resolve([]),
    openEpics: () => Promise.resolve([]),
  };
  const snapshot = await discover(
    source,
    {
      kind: "epic",
      ref: orgA(1),
      operationalBlockers: [
        {
          id: "op-11",
          issue: orgA(11),
          blockedBy: orgB(17),
          operation: "repair",
          reason: "task 11 blocked on tool",
        },
        {
          id: "op-12",
          issue: orgA(12),
          blockedBy: orgB(17),
          operation: "review",
          reason: "task 12 blocked on same tool",
        },
      ],
    },
    () => Promise.resolve(true),
    () => Promise.resolve(true),
  );
  const allKeys = items.filter((i) => !i.epic).map((i) => `${i.ref.repo}#${i.ref.number}`);
  const planned = planDiscovery(snapshot, {
    places: 3,
    active: [],
    manual: [],
    contributors: Object.fromEntries(allKeys.map((k) => [k, []])),
    choices: Object.fromEntries(allKeys.map((k) => [k, [choice]])),
    reviewerSlots: { Astra: 3 },
  });
  // Upstream org/b#18 has the deepest critical path (18 -> 17 -> 11/12 = 30m) and is scheduled first.
  assertEquals(planned[0].key, "org/b#18");
  assertEquals(planned[0].status, "candidate");
  assertEquals(planned[0].criticalMinutes, 30);
  const shared = planned.find((item) => item.key === "org/b#17");
  assertEquals(shared?.status, "waiting");
  assertEquals(shared?.sharedBy, 2);
  assertEquals(shared?.blockedBy, ["org/b#18"]);
  assertEquals(shared?.operationalReasons?.length, 2);
  // Same issue number in org/a#17 is unaffected and runs alongside org/a#13 and org/b#18.
  assertEquals(
    planned.filter((item) => item.status === "candidate").map((item) => item.key).sort(),
    ["org/a#13", "org/a#17", "org/b#18"],
  );

  // 2. {"waits":[[11,17],[17,11]]} — cycle holds its chain (including downstream 10 -> 11) while independent 13 runs.
  const cycleItems = [
    mkIssue(orgA(1), []),
    mkIssue(orgA(10)),
    mkIssue(orgA(11)),
    mkIssue(orgA(13)),
    mkIssue(orgB(17)),
  ];
  const cycleSnap = await discover(
    {
      issue: (r: IssueRef) => {
        const found = cycleItems.find((item) =>
          `${item.ref.repo}#${item.ref.number}` === `${r.repo}#${r.number}`
        );
        return found ? Promise.resolve(found) : Promise.reject(new Error("missing"));
      },
      children: (r: IssueRef) => Promise.resolve(r.number === 1 ? [orgA(10), orgA(13)] : []),
      blockers: (r: IssueRef) =>
        Promise.resolve(
          r.repo === "org/a" && r.number === 10
            ? [orgA(11)]
            : r.repo === "org/b" && r.number === 17
            ? [orgA(11)]
            : [],
        ),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([]),
    },
    {
      kind: "epic",
      ref: orgA(1),
      operationalBlockers: [
        {
          id: "op-loop",
          issue: orgA(11),
          blockedBy: orgB(17),
          operation: "repair",
          reason: "cyclic tool failure",
        },
      ],
    },
    () => Promise.resolve(true),
    () => Promise.resolve(true),
  );
  const cycleKeys = cycleItems.filter((i) => !i.epic).map((i) => `${i.ref.repo}#${i.ref.number}`);
  const cyclePlan = planDiscovery(cycleSnap, {
    places: 2,
    active: [],
    manual: [],
    contributors: Object.fromEntries(cycleKeys.map((k) => [k, []])),
    choices: Object.fromEntries(cycleKeys.map((k) => [k, [choice]])),
    reviewerSlots: { Astra: 2 },
  });
  assertEquals(
    cyclePlan.filter((item) => item.status === "candidate").map((item) => item.key),
    ["org/a#13"],
  );
  for (const heldKey of ["org/a#10", "org/a#11", "org/b#17"]) {
    const entry = cyclePlan.find((item) => item.key === heldKey);
    assertEquals(entry?.status, "waiting");
    assertEquals(entry?.reason, "Waiting on a dependency cycle");
  }
  // An unreported cycle (snapshot.cycles cleared) must still fail closed.
  assertThrows(
    () =>
      planDiscovery({ ...cycleSnap, cycles: [] }, {
        places: 2,
        active: [],
        manual: [],
        contributors: Object.fromEntries(cycleKeys.map((k) => [k, []])),
        choices: Object.fromEntries(cycleKeys.map((k) => [k, [choice]])),
        reviewerSlots: { Astra: 2 },
      }),
    Error,
    "Cyclic planning dependencies",
  );

  // 3. {"labels":["Josh"]} manual upstream task + closed upstream awaiting tool recheck.
  const manualTask = mkIssue(orgB(17), ["Josh"]);
  const blockedTask = mkIssue(orgA(11));
  const manualPlan = planDiscovery(
    {
      selected: [blockedTask],
      issues: [blockedTask, manualTask],
      children: [],
      dependencies: [{ issue: orgA(11), blockedBy: orgB(17) }],
      operationalDependencies: [
        {
          id: "op-josh",
          issue: orgA(11),
          blockedBy: orgB(17),
          operation: "repair",
          reason: "requires manual tool step",
        },
      ],
      dependencyClear: [manualTask],
      cycles: [],
      unverified: [],
      selectedComplete: false,
    },
    {
      places: 2,
      active: [],
      manual: [],
      contributors: { "org/a#11": [], "org/b#17": [] },
      choices: { "org/a#11": [choice], "org/b#17": [choice] },
      reviewerSlots: { Astra: 2 },
    },
  );
  assertEquals(manualPlan.find((i) => i.key === "org/b#17")?.status, "manual");
  assertEquals(manualPlan.find((i) => i.key === "org/a#11")?.status, "waiting");
  assertEquals(manualPlan.find((i) => i.key === "org/a#11")?.blockedBy, ["org/b#17"]);

  const closedUpstream: DirectorIssue = { ...mkIssue(orgB(17)), state: "closed" };
  const recheckPlan = planDiscovery(
    {
      selected: [blockedTask],
      issues: [blockedTask, closedUpstream],
      children: [],
      dependencies: [{ issue: orgA(11), blockedBy: orgB(17) }],
      operationalDependencies: [
        {
          id: "op-recheck",
          issue: orgA(11),
          blockedBy: orgB(17),
          operation: "repair",
          reason: "recheck installed tool after fix merged",
        },
      ],
      dependencyClear: [],
      cycles: [],
      unverified: [],
      selectedComplete: false,
    },
    {
      places: 2,
      active: [],
      manual: [],
      contributors: { "org/a#11": [] },
      choices: { "org/a#11": [choice] },
      reviewerSlots: { Astra: 2 },
    },
  );
  assertEquals(recheckPlan.find((i) => i.key === "org/a#11")?.status, "waiting");
  assertEquals(recheckPlan.find((i) => i.key === "org/a#11")?.reason, "Waiting for tool recheck");
  assertEquals(recheckPlan.find((i) => i.key === "org/a#11")?.blockedBy, ["org/b#17"]);
});
