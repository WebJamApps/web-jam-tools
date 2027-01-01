import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  checkPriorityChain,
  nativePriority,
  type PriorityIssue,
  readPriorityFacts,
} from "../src/shared/priority_chain.ts";
import { editedTitleAndLabels, run } from "../scripts/edit-issue.ts";
import { PRIORITY_MAP } from "../src/create-issue/lib.ts";

const repo = "WebJamApps/web-jam-tools";
const other = "WebJamApps/web-jam-back";
const id = (n: number, project = repo) => `${project}#${n}`;
function issue(
  n: number,
  priority: string | null,
  props: Partial<PriorityIssue> = {},
): PriorityIssue {
  return {
    id: id(n),
    priority,
    type: "Task",
    open: true,
    parent: null,
    labels: [],
    blockers: [],
    ...props,
  };
}

Deno.test("Priority: set minimum through every open branch and refuse an unapproved plan", () => {
  const facts = [
    issue(5, "High", { blockers: [id(20)] }),
    issue(10, "Medium", { blockers: [id(20), id(30)] }),
    issue(20, "Low", { blockers: [id(30)] }),
    issue(30, null),
  ];
  const request = [{ id: id(10), priority: "Medium" }];
  const check = checkPriorityChain(facts, request);
  assertEquals(check.raises.map((r) => [r.id, r.priority, r.requiredBy]), [
    [id(30), "High", id(5)],
    [id(20), "High", id(5)],
  ]);
  assertEquals(check.conflicts.length, 2);
  assertEquals(check.steps, []);
  const approved = checkPriorityChain(facts, [
    ...request,
    ...check.raises.map(({ id, priority }) => ({ id, priority })),
  ]);
  assertEquals(approved.conflicts, []);
  assertEquals(approved.steps.map((s) => s.id), [id(30), id(20)]);
  assertEquals(facts[3].priority, null);
});

Deno.test("Priority: proposed rows and link changes include external waits and respect removals", () => {
  const row = issue(0, "High", { id: repo + "#row-A" });
  const medium = issue(20, "Medium");
  const change = { id: row.id, blockers: [medium.id] };
  const plan = checkPriorityChain([row, medium], [change], true);
  assertEquals(plan.steps, [{ id: medium.id, priority: "High" }, change]);
  assert(
    checkPriorityChain([row, medium], [{ ...change, priority: "Urgent" }], true).conflicts.length,
  );
  row.blockers = [medium.id];
  row.priority = "Low";
  assertEquals(checkPriorityChain([row, medium], [{ id: row.id, blockers: [] }], true).steps, [{
    id: row.id,
    blockers: [],
  }]);
  assertEquals(
    checkPriorityChain([row, medium], [{ id: row.id, labels: ["Blocked"] }], true).raises,
    [],
  );
});

function urgentEpics(...numbers: number[]) {
  return numbers.map((n) => issue(n, "Urgent", { type: "Epic" }));
}

Deno.test("Priority: each repository admits three open Urgent Epics and refuses a fourth", () => {
  const facts = [
    ...urgentEpics(1, 2, 3, 4).map((epic) => ({ ...epic, priority: "High" })),
    ...urgentEpics(5, 6, 7).map((epic, i) => ({ ...epic, id: id(i + 1, other) })),
    issue(8, "Urgent", { type: "Epic", open: false }),
    issue(9, "Urgent", { type: "Epic", labels: ["needs DESIGN"] }),
    issue(10, "Urgent"),
  ];
  const changes = [1, 2, 3, 4].map((n) => ({ id: id(n), priority: "Urgent" }));
  for (const count of [1, 2, 3]) {
    const plan = checkPriorityChain(facts, changes.slice(0, count), false, 3);
    assertEquals(plan.conflicts, []);
    assertEquals(plan.steps, changes.slice(0, count));
  }
  assertEquals(checkPriorityChain(facts, changes, false, 4).conflicts, []);
  const refused = checkPriorityChain(facts, changes, false, 3);
  assertEquals(refused.steps, []);
  assertEquals(refused.conflicts.length, 4);
  assertStringIncludes(refused.conflicts[0], "limit of 3 Urgent Epics");
  for (const { id } of changes) assertStringIncludes(refused.conflicts[0], id);
});

Deno.test("Priority: a refused promotion names the edited Epic once and lists the incumbents", () => {
  const holders = urgentEpics(1, 2, 3);
  const candidate = issue(4, "High", { type: "Epic" });
  const plan = checkPriorityChain(
    [...holders, candidate],
    [{ id: candidate.id, priority: "Urgent" }],
    false,
    3,
  );
  assertEquals(plan.steps, []);
  assertEquals(plan.conflicts.length, 1);
  assertStringIncludes(plan.conflicts[0], `${candidate.id} cannot be Urgent`);
  assertStringIncludes(
    plan.conflicts[0],
    `reached by ${holders.map((epic) => epic.id).join(", ")}`,
  );
});

Deno.test("Priority: switch releases the outgoing branch from leaves up before advancing the new branch", () => {
  const outgoing = issue(1, "Urgent", { type: "Epic" });
  const incoming = issue(2, "High", { type: "Epic" });
  const facts = [
    issue(22, "High", { parent: incoming.id }),
    incoming,
    outgoing,
    issue(11, "Urgent", { parent: outgoing.id }),
  ];
  const plan = checkPriorityChain(
    [...facts, ...urgentEpics(4, 5)],
    facts.map((i) => ({ id: i.id, priority: i.priority === "High" ? "Urgent" : "High" })),
    false,
    3,
  );
  assertEquals(plan.conflicts, []);
  assertEquals(plan.steps.map((s) => s.id), [id(11), id(1), id(2), id(22)]);
  const invalid = checkPriorityChain(facts, [{ id: outgoing.id, priority: "Medium" }]);
  assertStringIncludes(invalid.conflicts.join(" "), id(11));
  assertEquals(invalid.steps, []);
});

Deno.test("Priority: nested Epics need distinct Urgent positions, exemptions only affect the count", () => {
  const outer = issue(1, "Urgent", { type: "Epic" });
  const inner = issue(2, "Urgent", { type: "Epic", parent: outer.id });
  const child = issue(3, "High", { parent: inner.id });
  const facts = [outer, inner, child];
  const urgent = [{ id: child.id, priority: "Urgent" }];
  const same = checkPriorityChain(facts, urgent);
  assertStringIncludes(same.conflicts.join(" "), outer.id);
  assertEquals(checkPriorityChain(facts, urgent, false, 2).conflicts, []);
  outer.id = id(1, other);
  inner.parent = outer.id;
  assertEquals(checkPriorityChain(facts, urgent).conflicts, []);
  outer.priority = "Medium";
  inner.labels = ["Needs Design"];
  const high = checkPriorityChain(facts, urgent);
  assertStringIncludes(high.conflicts.join(" "), outer.id);
  assertStringIncludes(high.conflicts.join(" "), "Medium");
  assertEquals(checkPriorityChain(facts, [{ id: child.id, priority: "Medium" }]).conflicts, []);
});

Deno.test("Priority: cyclic family and dependency reads fail closed, closed blockers terminate a path", () => {
  const a = issue(1, "Low", { blockers: [id(2)] });
  const b = issue(2, "Low", { blockers: [a.id] });
  const proposal = [{ id: a.id, priority: "Urgent" }];
  assertThrows(() => checkPriorityChain([a, b], proposal), Error, "Dependency cycle");
  assertThrows(() => checkPriorityChain([a], proposal), Error, "Missing");
  b.open = false;
  assertEquals(checkPriorityChain([a, b], proposal).conflicts, []);
  a.parent = b.id;
  b.parent = a.id;
  assertThrows(() => checkPriorityChain([a, b], proposal), Error, "Parent cycle");
});

Deno.test("Priority: distinguish absence, malformed fields and a native option", () => {
  assertEquals(nativePriority([]), null);
  assertEquals(
    nativePriority([{ issue_field_name: "Priority", single_select_option: null }]),
    null,
  );
  const valid = { issue_field_name: "Priority", single_select_option: { name: "High" } };
  assertEquals(nativePriority([valid]), "High");
  for (
    const fields of [null, {}, [null], [{}], [valid, valid], [{ issue_field_name: "Priority" }], [{
      ...valid,
      single_select_option: { name: "unknown" },
    }]]
  ) {
    assertThrows(() => nativePriority(fields));
  }
});

function fields(i: PriorityIssue) {
  return i.priority
    ? [{ issue_field_name: "Priority", single_select_option: { name: i.priority } }]
    : [];
}
function wire(i: PriorityIssue) {
  const [name, n] = i.id.split("#");
  return {
    repository_url: `https://api.github.com/repos/${name}`,
    number: Number(n),
    state: i.open ? "open" : "closed",
    type: i.type ? { name: i.type } : null,
    labels: i.labels.map((name) => ({ name })),
    issue_field_values: fields(i),
    parent_issue_url: i.parent
      ? "https://api.github.com/repos/" + i.parent.replace("#", "/issues/")
      : null,
  };
}

/** In-memory GitHub, with separate write and native read-back receipts. */
function github(
  issues: PriorityIssue[],
  summaries: (i: PriorityIssue) => Record<string, unknown> = () => ({}),
) {
  const record = (i: PriorityIssue) => ({ ...wire(i), ...summaries(i) });
  const log: string[] = [];
  const reads: string[] = [];
  const settings = {
    limit: 3,
    failPath: "",
    failWrite: "",
    stale: "",
    beforeRead: (_path: string) => {},
  };
  const reply = (value: unknown, code = 0) =>
    Promise.resolve({ stdout: JSON.stringify(value), stderr: "", code });
  const find = (key: string) => issues.find((i) => i.id === key)!;
  const node = (i: PriorityIssue) => "I_node" + issues.indexOf(i);
  const runCmd = (cmd: string[]) => {
    const path = cmd[2];
    if (path === "edit") {
      const target = find(id(Number(cmd[3])));
      target.labels =
        editedTitleAndLabels(cmd.slice(6), { title: "", labels: target.labels }).labels;
      log.push(`labels ${target.id}`);
      return reply({});
    }
    if (path === "graphql") {
      const query = cmd[4];
      if (query.includes("issueTypes")) {
        return reply({
          data: { repository: { issueTypes: { nodes: [{ id: "IT_epic", name: "Epic" }] } } },
        });
      }
      const target = issues.find((i) => query.includes(`"${node(i)}"`))!;
      if (query.includes("updateIssueFieldValue")) {
        const level = Object.values(PRIORITY_MAP).find((p) => query.includes(p.node_id))!.name;
        log.push(`set ${target.id} ${level}`);
        if (settings.failWrite === target.id) return reply({}, 1);
        if (settings.stale !== target.id) target.priority = level;
        return reply({ data: { updateIssueFieldValue: { clientMutationId: null } } });
      }
      if (query.includes("addSubIssue")) {
        const parent = issues.find((i) => query.includes(`issueId: "${node(i)}"`))!;
        const child = issues.find((i) => query.includes(`subIssueId: "${node(i)}"`))!;
        log.push(`parent ${child.id} ${parent.id}`);
        child.parent = parent.id;
        return reply({ data: { addSubIssue: {} } });
      }
      assertStringIncludes(query, "updateIssue");
      target.type = "Epic";
      log.push(`type ${target.id}`);
      return reply({ data: { updateIssue: {} } });
    }
    reads.push(path);
    settings.beforeRead(path);
    if (settings.failPath && path.includes(settings.failPath)) return reply({}, 1);
    const [, owner, name, , number] = path.split("/");
    const project = `${owner}/${name}`;
    const target = find(id(Number(number), project));
    if (cmd.includes("--slurp")) {
      assert(cmd.includes("--paginate"));
      const rows = path.includes("?state=open")
        ? issues.filter((i) => i.id.startsWith(project + "#") && i.type === "Epic")
        : path.includes("/blocked_by")
        ? target.blockers.map(find)
        : path.includes("/blocking")
        ? issues.filter((i) => i.blockers.includes(target.id))
        : issues.filter((i) => i.parent === target.id);
      return reply([[{ pull_request: {}, state: "open" }], rows.map(record)]);
    }
    assert(target, path);
    switch (cmd.at(-1)) {
      case ".node_id":
        return Promise.resolve({ stdout: node(target), stderr: "", code: 0 });
      case ".issue_field_values":
        log.push(`verify ${target.id}`);
        return reply(fields(target));
      case ".type":
        return reply(wire(target).type);
      case "{node_id, parent_issue_url}":
        return reply({ ...wire(target), node_id: node(target) });
      case ".parent_issue_url | tojson":
        return reply(wire(target).parent_issue_url);
      default:
        return reply(record(target));
    }
  };
  async function edit(...args: string[]) {
    const output: string[] = [];
    const { log, error } = console;
    console.log = console.error = (...values: unknown[]) => output.push(values.join(" "));
    try {
      const code = await run(["--repo", repo, "--issue", "10", ...args], {
        urgentEpicLimit: () => settings.limit,
        runCmd,
        readFileText: () => Promise.reject(new Error("Unexpected file read")),
        sleep: () => Promise.resolve(),
      });
      return { code, text: output.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  }
  return { log, reads, settings, runCmd, edit };
}

Deno.test("Priority: paginated links include cross-repo ancestors, skip closed nodes and visit each relation once", async () => {
  const g = github([
    issue(10, "Medium", { blockers: [id(20), id(40)] }),
    issue(20, "High", { parent: id(20, other) }),
    issue(20, "High", { type: "Epic", id: id(20, other) }),
    issue(40, "Medium", { open: false, blockers: [id(30)] }),
    issue(30, "Low"),
    issue(5, "Medium", { blockers: [id(20)] }),
    issue(6, "Medium", { blockers: [id(10)] }),
  ]);
  const facts = await readPriorityFacts(g.runCmd, [{ id: id(10) }]);
  assertEquals(facts.map((i) => i.id), [id(10), id(20), id(20, other), id(6)]);
  assertEquals(new Set(g.reads).size, g.reads.length);
  assert(!g.reads.includes(`repos/${repo}/issues/20`));
  assertEquals(g.log, []);
});

Deno.test("edit-issue: shared demand raises and verifies direct and deeper prerequisites first", async () => {
  for (const shared of [20, 30]) {
    const g = github([
      issue(10, "Low", { blockers: [id(20)] }),
      issue(20, "Low", { blockers: shared === 30 ? [id(30)] : [] }),
      issue(30, "Low"),
      issue(5, "High", { blockers: [id(shared)] }),
      issue(6, "Medium", { parent: id(5) }),
    ], (i) => i.id === id(shared) ? { issue_dependencies_summary: { blocking: 2 } } : {});
    const result = await g.edit("--priority", "Medium");
    assertEquals(result.code, 0, result.text);
    assertEquals(g.log, [
      `set ${id(shared)} High`,
      `verify ${id(shared)}`,
      ...(shared === 30 ? [`set ${id(20)} Medium`, `verify ${id(20)}`] : []),
      `set ${id(10)} Medium`,
      `verify ${id(10)}`,
    ]);
    assert(!g.reads.some((path) => path.includes("/sub_issues")));
  }
});

Deno.test("Priority: new links read shared waiters once without following unrelated branches", async () => {
  const g = github([
    issue(10, "Medium"),
    issue(20, "Low"),
    issue(5, "Low", { blockers: [id(20), id(40)] }),
    issue(4, "High", { blockers: [id(5)] }),
    issue(40, "High"),
  ]);
  const changes = [{ id: id(10), blockers: [id(20)] }];
  const facts = await readPriorityFacts(g.runCmd, changes);
  assertEquals(checkPriorityChain(facts, changes, true).steps, [
    { id: id(20), priority: "High" },
    ...changes,
  ]);
  assertEquals(new Set(g.reads).size, g.reads.length);
  assert(!g.reads.some((path) => path.includes("/issues/40/")));
});

Deno.test("edit-issue: preview the chain, verify deepest first across repositories and skip confirmed writes", async () => {
  const facts = [
    issue(10, "Medium", { blockers: [id(20)] }),
    issue(20, "Medium", { blockers: [id(10, other)] }),
    issue(10, null, { id: id(10, other) }),
  ];
  const g = github(facts);
  const preview = await g.edit("--priority", "High", "--dry-run");
  assertEquals(preview.code, 0, preview.text);
  assertStringIncludes(preview.text, id(20));
  assertStringIncludes(preview.text, id(10, other));
  assertEquals(g.log, []);
  g.settings.failWrite = id(20);
  const partial = await g.edit("--priority", "High");
  assertEquals(partial.code, 1, partial.text);
  assertStringIncludes(partial.text, "Confirmed: set " + id(10, other));
  assertStringIncludes(partial.text, "Untouched: set " + id(10));
  assertEquals(g.log, [
    `set ${id(10, other)} High`,
    `verify ${id(10, other)}`,
    `set ${id(20)} High`,
  ]);
  g.settings.failWrite = "";
  g.log.length = 0;
  const done = await g.edit("--priority", "High");
  assertEquals(done.code, 0, done.text);
  assertEquals(g.log, [
    `set ${id(20)} High`,
    `verify ${id(20)}`,
    `set ${id(10)} High`,
    `verify ${id(10)}`,
  ]);
});

Deno.test("edit-issue: urgent wait, unreadable chain, waiting minimum and stale read-back stop dependent writes", async () => {
  const facts = [issue(10, "Medium", { blockers: [id(20)] }), issue(20, "Medium")];
  const g = github(facts);
  for (const path of ["", "20/dependencies/blocked_by", "10/dependencies/blocking"]) {
    g.settings.failPath = path;
    const result = await g.edit("--priority", path ? "High" : "Urgent", "--add-label", "Josh");
    assertEquals(result.code, 1);
    assertStringIncludes(result.text, path || id(20));
    assertEquals(g.log, []);
  }
  g.settings.failPath = "";
  facts.push(issue(5, "High", { blockers: [id(10)] }));
  const denied = await g.edit("--priority", "Low");
  assertEquals(denied.code, 1);
  assertStringIncludes(denied.text, id(5));
  assertEquals(g.log, []);
  g.settings.stale = id(20);
  const result = await g.edit("--priority", "High");
  assertEquals(result.code, 1);
  assertStringIncludes(result.text, id(20));
  assertEquals(g.log, [`set ${id(20)} High`, ...Array(3).fill(`verify ${id(20)}`)]);
});

Deno.test("edit-issue: High through an unchanged prerequisite, and a stale Urgent corrected without lowering its blocker", async () => {
  const target = issue(10, "Medium", { blockers: [id(20)] });
  const blocker = issue(20, "High", { blockers: [id(30)] });
  const end = issue(30, "Low");
  const g = github([target, blocker, end]);
  const result = await g.edit("--priority", "High");
  assertEquals(result.code, 0, result.text);
  assertEquals(g.log, [
    `set ${id(30)} High`,
    `verify ${id(30)}`,
    `set ${id(10)} High`,
    `verify ${id(10)}`,
  ]);
  target.priority = blocker.priority = "Urgent";
  blocker.blockers = [];
  g.log.length = 0;
  assertEquals((await g.edit("--priority", "High")).code, 0);
  assertEquals(g.log, [`set ${id(10)} High`, `verify ${id(10)}`]);
  blocker.open = false;
  blocker.blockers = [id(30)];
  end.priority = "Low";
  g.log.length = 0;
  assertEquals((await g.edit("--priority", "Urgent")).code, 0);
  assertEquals(g.log, [`set ${id(10)} Urgent`, `verify ${id(10)}`]);
});

Deno.test("edit-issue: a prerequisite cannot be raised above its parent, even through a chain", async () => {
  const g = github([
    issue(10, "Medium", { blockers: [id(20)] }),
    issue(20, "Medium", { blockers: [id(30)] }),
    issue(30, "Low", { parent: id(1, other) }),
    issue(1, "Medium", { id: id(1, other), type: "Epic" }),
  ]);
  const refused = await g.edit("--priority", "High");
  assertEquals(refused.code, 1);
  for (const cause of [id(10), id(30), id(1, other), "Medium"]) {
    assertStringIncludes(refused.text, cause);
  }
  assertEquals(g.log, []);
});

Deno.test("edit-issue: the next command picks up a changed limit without lowering any Epic", async () => {
  const target = issue(10, "High", { type: "Epic" });
  const g = github([target, ...urgentEpics(1, 2)]);
  g.settings.limit = 2;
  assertEquals((await g.edit("--priority", "Urgent")).code, 1);
  assertEquals(g.log, []);
  g.settings.limit = 3;
  assertEquals((await g.edit("--priority", "Urgent")).code, 0);
  assertEquals(g.log, [`set ${target.id} Urgent`, `verify ${target.id}`]);
});

Deno.test("edit-issue: count native Epics on page two before a conversion or design-label removal", async () => {
  const ordinary = issue(1, "Urgent", { type: "Epic" });
  const target = issue(10, "Urgent");
  const design = issue(2, "Urgent", { type: "Epic", labels: ["Needs Design"] });
  const g = github([
    ordinary,
    target,
    design,
    ...urgentEpics(4, 5),
    issue(3, "Urgent", { open: false, type: "Epic" }),
  ]);
  const denied = await g.edit("--type", "Epic");
  assertEquals(denied.code, 1);
  assertStringIncludes(denied.text, ordinary.id);
  assertStringIncludes(denied.text, target.id);
  assertEquals(g.log, []);
  const approved = await g.edit("--type", "Epic", "--add-label", "Needs Design");
  assertEquals(approved.code, 0, approved.text);
  assertEquals(g.log, [`labels ${target.id}`, `type ${target.id}`]);
  g.log.length = 0;
  for (
    const flag of [
      "--remove-label=needs design",
      '--remove-label="Needs Design",bug',
      "--add-label=Blocked",
    ]
  ) {
    assertEquals((await g.edit(flag)).code, 1);
    assertEquals(g.log, []);
  }
  const clear = await g.edit("--remove-label", "Needs Design", "--priority", "High");
  assertEquals(clear.code, 0, clear.text);
  assertEquals(g.log, [`set ${target.id} High`, `verify ${target.id}`, `labels ${target.id}`]);
});

Deno.test("edit-issue: clearing a wait never promotes, adding a wait follows an approved reduction", async () => {
  const target = issue(10, "Urgent");
  const g = github([target]);
  assertEquals((await g.edit("--add-label", "bug,blocked")).code, 1);
  assertEquals(g.log, []);
  const result = await g.edit("--priority", "High", "--add-label=Blocked");
  assertEquals(result.code, 0, result.text);
  assertEquals(g.log, [`set ${target.id} High`, `verify ${target.id}`, `labels ${target.id}`]);
  g.log.length = 0;
  assertEquals((await g.edit("--remove-label", "Blocked")).code, 0);
  assertEquals(g.log, [`labels ${target.id}`]);
  assertEquals(target.priority, "High");
  g.reads.length = 0;
  assertEquals((await g.edit("--add-label", "Josh")).code, 0);
  assertEquals(g.reads, []);
});

Deno.test("edit-issue: move across repositories checks descendants and the proposed parent before any write", async () => {
  const parent = issue(1, "Medium", { type: "Epic", id: id(1, other) });
  const child = issue(5, "High", { parent: id(10) });
  const target = issue(10, "High", { parent: id(2), type: "Epic" });
  const g = github([target, child, parent, issue(2, "High", { type: "Epic" })]);
  const move = ["--parent", parent.id, "--replace-parent"];
  assertEquals((await g.edit(...move)).code, 1);
  const denied = await g.edit(...move, "--priority", "Medium");
  assertEquals(denied.code, 1);
  assertStringIncludes(denied.text, child.id);
  assertEquals(g.log, []);
  child.priority = "Medium";
  const result = await g.edit(...move, "--priority", "Medium");
  assertEquals(result.code, 0, result.text);
  assertEquals(g.log, [
    `set ${id(10)} Medium`,
    `verify ${id(10)}`,
    `parent ${target.id} ${parent.id}`,
  ]);
});

Deno.test("edit-issue: refresh catches a new rival and unreadable parent before writing", async () => {
  const target = issue(10, "High", { type: "Epic" });
  const facts = [target, ...urgentEpics(3, 4)];
  const g = github(facts);
  let count = 0;
  g.settings.beforeRead = (path) => {
    if (path.includes("?state=open") && ++count === 2) {
      facts.push(issue(2, "Urgent", { type: "Epic" }));
    }
  };
  const refused = await g.edit("--priority", "Urgent");
  assertEquals(refused.code, 1, refused.text);
  assertStringIncludes(refused.text, id(2));
  assertEquals(g.log, []);
  target.parent = id(2);
  g.settings.beforeRead = (path) => {
    if (path.endsWith("/issues/10") && ++count === 4) g.settings.failPath = "/issues/2";
  };
  const missing = await g.edit("--priority", "Medium");
  assertEquals(missing.code, 1, missing.text);
  assertStringIncludes(missing.text, "issues/2");
  assertEquals(g.log, []);
});

Deno.test("edit-issue: Blocked cannot hide a new parent violation, even between approved writes", async () => {
  const parent = issue(10, "Urgent", { type: "Epic" });
  const child = issue(11, "Urgent", { parent: parent.id, labels: ["Blocked"] });
  const g = github([parent, child]);
  const denied = await g.edit("--priority", "High");
  assertEquals(denied.code, 1, denied.text);
  assertStringIncludes(denied.text, child.id);
  assertStringIncludes(denied.text, `parent Epic ${parent.id}`);
  assertEquals(g.log, []);

  const lowerParent = { id: parent.id, priority: "High" };
  const lowerChild = { id: child.id, priority: "High" };
  const plan = checkPriorityChain([parent, child], [lowerParent, lowerChild]);
  assertEquals(plan.conflicts, []);
  assertEquals(plan.steps, [lowerChild, lowerParent]);
});

Deno.test("edit-issue: child totals require distinct issues including closed children before any write", async () => {
  const parent = issue(10, "High", { type: "Epic" });
  const closed = issue(11, "High", { parent: parent.id, open: false });
  const open = issue(12, "Medium", { parent: parent.id });
  const withTotal = (total: number, ...children: PriorityIssue[]) =>
    github(
      [parent, ...children],
      (i) =>
        i === parent
          ? { sub_issues_summary: { total, completed: children.filter((i) => !i.open).length } }
          : {},
    );
  for (const g of [withTotal(1), withTotal(2, closed, closed)]) {
    const denied = await g.edit("--priority", "Medium");
    assertEquals(denied.code, 1, denied.text);
    assertStringIncludes(denied.text, "sub_issues");
    assertEquals(g.log, []);
  }
  const complete = withTotal(2, closed, open);
  const result = await complete.edit("--priority", "Medium");
  assertEquals(result.code, 0, result.text);
  assertEquals(complete.log, [`set ${parent.id} Medium`, `verify ${parent.id}`]);
  assert(!complete.reads.some((path) => path.includes("/issues/11")));
});

Deno.test("Priority: trust an explicit zero summary and reject malformed, failed or incomplete reads", async () => {
  const root = issue(10, "Low");
  const response = (v: unknown) => Promise.resolve({ stdout: JSON.stringify(v), code: 0 });
  const data = {
    ...wire(root),
    issue_dependencies_summary: { blocked_by: 0, blocking: 0 },
    sub_issues_summary: { total: 0 },
  };
  let count = 0;
  const facts = await readPriorityFacts(() => {
    count++;
    return response(data);
  }, [{ id: root.id }]);
  assertEquals(count, 1);
  assertEquals(facts, [root]);
  for (
    const bad of [
      { ...data, state: ["open"] },
      { ...data, labels: [null] },
      { ...data, type: {} },
      { ...data, issue_field_values: null },
      { ...data, number: 11 },
      { ...data, number: 0 },
    ]
  ) {
    await assertRejects(() => readPriorityFacts(() => response(bad), [{ id: root.id }]));
  }
  for (const invalid of [[], [null], [[{}]], [[]], [[wire(root), wire(root)]]]) {
    await assertRejects(() =>
      readPriorityFacts(
        (cmd) =>
          cmd.includes("--slurp")
            ? response(invalid)
            : response({ ...data, issue_dependencies_summary: { blocked_by: 1 } }),
        [{ id: root.id }],
      )
    );
  }
});

Deno.test("edit-issue: a late parent change cannot replace a different parent", async () => {
  const target = issue(10, "Low", { parent: id(1) });
  const g = github([target, issue(1, "Medium"), issue(2, "Medium")]);
  let directReads = 0;
  g.settings.beforeRead = (path) => {
    if (path.endsWith("/issues/10") && ++directReads === 3) target.parent = id(3);
  };
  const result = await g.edit("--parent", "2", "--replace-parent");
  assertEquals(result.code, 1, result.text);
  assertStringIncludes(result.text, "parent changed");
  assertEquals(g.log, []);
});

Deno.test("Priority: a capped waiting issue passes down its permitted level, not its raw level", () => {
  // Case 1: 10 (Medium) waits on 20 (Medium), and stale Urgent 7 also waits on 20.
  // Raising 10 to High must raise 20 to High, never Urgent.
  const case1 = checkPriorityChain(
    [
      issue(10, "Medium", { blockers: [id(20)] }),
      issue(20, "Medium"),
      issue(7, "Urgent", { blockers: [id(20)] }),
    ],
    [{ id: id(10), priority: "High" }],
    true,
  );
  assertEquals(case1.conflicts, []);
  assertEquals(case1.raises.map((r) => [r.id, r.priority]), [[id(20), "High"]]);
  assertEquals(case1.steps, [
    { id: id(20), priority: "High" },
    { id: id(10), priority: "High" },
  ]);

  // Case 2: stale Urgent 5 waits on Medium 10. Raising 10 to High is enough.
  const case2 = checkPriorityChain(
    [
      issue(5, "Urgent", { blockers: [id(10)] }),
      issue(10, "Medium"),
    ],
    [{ id: id(10), priority: "High" }],
    true,
  );
  assertEquals(case2.conflicts, []);
  assertEquals(case2.steps, [{ id: id(10), priority: "High" }]);
});

Deno.test("Priority: existing conflicts compare kind and magnitude, not rival wording", () => {
  // Releasing one position still leaves an existing conflict among four Epics.
  const epics = urgentEpics(1, 2, 3, 4, 5);
  const lowerOne = checkPriorityChain(epics, [{ id: id(1), priority: "High" }], false, 3);
  assertEquals(lowerOne.conflicts, []);
  assertEquals(lowerOne.steps, [{ id: id(1), priority: "High" }]);

  const lowerTwo = checkPriorityChain(
    epics,
    [
      { id: id(1), priority: "High" },
      { id: id(2), priority: "High" },
    ],
    false,
    3,
  );
  assertEquals(lowerTwo.conflicts, []);
  assertEquals(lowerTwo.steps.length, 2);

  // Raising a Medium Epic to High narrows the gap above an already-Urgent child.
  const narrow = checkPriorityChain([
    issue(10, "Medium", { type: "Epic" }),
    issue(11, "Urgent", { parent: id(10) }),
  ], [{ id: id(10), priority: "High" }]);
  assertEquals(narrow.conflicts, []);
  assertEquals(narrow.steps, [{ id: id(10), priority: "High" }]);

  // Making an existing gap worse (lowering Epic from High to Medium over Urgent child) still fails.
  const worse = checkPriorityChain([
    issue(10, "High", { type: "Epic" }),
    issue(11, "Urgent", { parent: id(10) }),
  ], [{ id: id(10), priority: "Medium" }]);
  assertEquals(worse.conflicts.length, 1);
  assertStringIncludes(worse.conflicts[0], id(11));
});

Deno.test("Priority: wide graph bounds reads and skips unrelated Epics and child chains", async () => {
  const shared = issue(500, "Medium");
  const e1 = issue(1, "Urgent", { type: "Epic" });
  const e2 = issue(2, "High", { type: "Epic" });
  const e1Children = Array.from(
    { length: 15 },
    (_, i) => issue(100 + i, "Medium", { parent: e1.id, blockers: i === 0 ? [shared.id] : [] }),
  );
  const e2Children = Array.from(
    { length: 15 },
    (_, i) => issue(200 + i, "Medium", { parent: e2.id, blockers: i === 0 ? [shared.id] : [] }),
  );
  const all = [e1, e2, shared, ...e1Children, ...e2Children];
  const byId = new Map(all.map((i) => [i.id, i]));
  const wireWithSummary = (i: PriorityIssue) => ({
    ...wire(i),
    issue_dependencies_summary: {
      blocked_by: i.blockers.length,
      blocking: all.filter((other) => other.blockers.includes(i.id)).length,
    },
    sub_issues_summary: {
      total: all.filter((other) => other.parent === i.id).length,
    },
  });
  const reads: string[] = [];
  const call = (cmd: string[]) => {
    const path = cmd[2];
    reads.push(path);
    const [, owner, name, , number] = path.split("/");
    const project = `${owner}/${name}`;
    const target = byId.get(id(Number(number), project));
    if (cmd.includes("--slurp")) {
      const rows = path.includes("?state=open")
        ? all.filter((i) => i.type === "Epic")
        : path.includes("/blocked_by")
        ? target!.blockers.map((b) => byId.get(b)!)
        : path.includes("/blocking")
        ? all.filter((i) => i.blockers.includes(target!.id))
        : all.filter((i) => i.parent === target!.id);
      return Promise.resolve({ code: 0, stdout: JSON.stringify([rows.map(wireWithSummary)]) });
    }
    return Promise.resolve({ code: 0, stdout: JSON.stringify(wireWithSummary(target!)) });
  };

  // Lowering Urgent Epic E1 reads E1's children and open Epics, not E2's children or child blockers.
  const facts = await readPriorityFacts(call, [{ id: e1.id, priority: "High" }]);
  assert(!reads.some((p) => p.includes("/issues/2/sub_issues")));
  assert(!reads.some((p) => p.includes("/issues/100/dependencies/")));
  assert(!reads.some((p) => p.includes("/issues/500")));
  assert(reads.length <= 4, `expected bounded reads, got ${reads.length}: ${reads.join(", ")}`);
  assert(!facts.some((i) => i.id.startsWith(`${repo}#20`)));

  // Raising Medium Epic E2 skips even E2's own children.
  reads.length = 0;
  await readPriorityFacts(call, [{ id: e2.id, priority: "High" }]);
  assert(!reads.some((p) => p.includes("/sub_issues")));
  assertEquals(reads.length, 1);
});

Deno.test("edit-issue: refresh ignores unrelated concurrent edits to non-target issues", async () => {
  const target = issue(10, "Urgent", { type: "Epic" });
  const unrelated = issue(2, "Urgent", { type: "Epic" });
  const other = issue(3, "Medium", { type: "Epic" });
  const g = github([target, unrelated, other]);
  let epicScans = 0;
  g.settings.beforeRead = (path) => {
    // After the write lands, another session lowers unrelated Epic #3.
    if (path.includes("?state=open") && ++epicScans === 3) {
      other.priority = "Low";
    }
  };
  const result = await g.edit("--priority", "High");
  assertEquals(result.code, 0, result.text);
  assertEquals(target.priority, "High");
  assertEquals(g.log, [`set ${id(10)} High`, `verify ${id(10)}`]);
});

Deno.test("edit-issue: an Urgent child under a counted Epic reads the competing Epics, other edits do not", async () => {
  const child = issue(10, "High", { parent: id(1) });
  const g = github([child, ...urgentEpics(1, 2, 3, 4)]);
  g.reads.length = 0;
  assertEquals((await g.edit("--priority", "Medium", "--dry-run")).code, 0);
  assert(!g.reads.some((p) => p.includes("?state=open")));
  g.reads.length = 0;
  const refused = await g.edit("--priority", "Urgent");
  assertEquals(refused.code, 1, refused.text);
  assert(g.reads.some((p) => p.includes("?state=open")));
  assertStringIncludes(refused.text, id(2));
  assertEquals(g.log, []);
  assertEquals(child.priority, "High");
});

Deno.test("Priority: reparenting an Urgent issue under a counted Epic reads that repository's Epics", async () => {
  const child = issue(10, "Urgent");
  const facts = [
    child,
    issue(1, "Urgent", { type: "Epic", id: id(1, other) }),
    issue(2, "Urgent", { type: "Epic", id: id(2, other) }),
  ];
  const g = github(facts);
  const read = await readPriorityFacts(g.runCmd, [{ id: child.id, parent: id(1, other) }]);
  assertEquals(read.map((i) => i.id).sort(), [child.id, id(1, other), id(2, other)].sort());
});
