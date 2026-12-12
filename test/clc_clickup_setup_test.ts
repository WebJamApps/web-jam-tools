// Tests for src/clc/clickup_setup.ts (web-jam-tools#2100). Every test uses a mocked fetch and a
// scoped temp HOME; none touches real ClickUp or Josh's Dropbox.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  BOARD_FILE,
  DATA_DIR_SUFFIX,
  type Deps,
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  run,
  STATE_FILE,
  TOKEN_FILE,
} from "../src/clc/clickup_setup.ts";

const TOKEN = "pk_test_SECRET_123";
const REPO_ROOT = new URL("..", import.meta.url).pathname;

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  auth: string | null;
}

interface Rec {
  id: string;
  name: string;
}

interface TaskRec extends Rec {
  checklists: { id: string; name: string; items: Rec[] }[];
  dependencies: { task_id: string; depends_on: string }[];
}

/** What the fake ClickUp holds; pass one fake's world to the next to share it across runs. */
interface World {
  nextId: number;
  folders: Map<string, Rec[]>;
  lists: Map<string, Rec[]>;
  tasks: Map<string, TaskRec[]>;
  views: Map<string, Rec[]>;
}

function newWorld(): World {
  return { nextId: 1, folders: new Map(), lists: new Map(), tasks: new Map(), views: new Map() };
}

interface FakeOptions {
  teams?: { id: string; name: string }[];
  spaces?: { id: string; name: string; statuses: { status: string }[] }[];
  world?: World;
  /** Answer one call instead of the fake, creating nothing: a Response, or an Error to lose it. */
  override?: (call: Call, postIndex: number) => Response | Error | undefined;
  /** Runs after the fake made a create: a Response replaces its answer, an Error loses it. */
  afterCommit?: (call: Call, postIndex: number) => Response | Error | undefined;
}

const SPACE_STATUSES = [
  { status: "backlog" },
  { status: "ready for sprint" },
  { status: "in progress" },
  { status: "waiting / council review" },
  { status: "done" },
];

const VIEW_FIELDS = [
  "name",
  "type",
  "grouping",
  "divide",
  "sorting",
  "filters",
  "columns",
  "team_sidebar",
  "settings",
];

function isStringArray(v: unknown): boolean {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/** Checks a Create Folder View body against the ClickUp v2 schema's required fields. */
function viewBodyError(body: Record<string, unknown> | undefined): string | null {
  const missing = VIEW_FIELDS.filter((k) => body?.[k] === undefined);
  if (missing.length > 0) return `missing ${missing.join(", ")}`;
  const divide = body?.divide as Record<string, unknown> | null;
  const grouping = body?.grouping as Record<string, unknown> | null;
  if (!isStringArray(divide?.collapsed)) return "divide.collapsed must be an array of strings";
  if (!isStringArray(grouping?.collapsed)) return "grouping.collapsed must be an array of strings";
  return null;
}

/** A minimal in-memory ClickUp that hands out sequential ids. */
function fakeClickUp(opts: FakeOptions = {}) {
  const world = opts.world ?? newWorld();
  const calls: Call[] = [];
  let posts = 0;
  const id = () => `id${world.nextId++}`;
  const allTasks = () => [...world.tasks.values()].flat();
  const findTask = (taskId: string) => allTasks().find((t) => t.id === taskId);
  const json = (v: unknown) => Response.json(v);
  const notFound = () => new Response("not found", { status: 404 });

  const read = (path: string): Response => {
    if (path === "/team") return json({ teams: opts.teams ?? [{ id: "W1", name: "Church" }] });
    if (/^\/team\/[^/]+\/space\?archived=false$/.test(path)) {
      return json({
        spaces: opts.spaces ?? [{ id: "S1", name: "Committee", statuses: SPACE_STATUSES }],
      });
    }
    let m = path.match(/^\/space\/([^/]+)\/folder\?archived=false$/);
    if (m) return json({ folders: world.folders.get(m[1]) ?? [] });
    m = path.match(/^\/folder\/([^/]+)\/list\?archived=false$/);
    if (m) return world.lists.has(m[1]) ? json({ lists: world.lists.get(m[1]) }) : notFound();
    m = path.match(/^\/folder\/([^/]+)\/view$/);
    if (m) return world.views.has(m[1]) ? json({ views: world.views.get(m[1]) }) : notFound();
    m = path.match(/^\/list\/([^/]+)\/task\?archived=false&include_closed=true&page=(\d+)$/);
    if (m) {
      const tasks = world.tasks.get(m[1]);
      if (!tasks) return notFound();
      const page = tasks.slice(Number(m[2]) * 100, Number(m[2]) * 100 + 100);
      return json({ tasks: page, last_page: (Number(m[2]) + 1) * 100 >= tasks.length });
    }
    m = path.match(/^\/task\/([^/]+)$/);
    if (m) {
      const task = findTask(m[1]);
      return task ? json(task) : notFound();
    }
    return notFound();
  };

  const create = (path: string, body: Record<string, unknown> | undefined): Response => {
    const name = String(body?.name);
    let m = path.match(/^\/space\/([^/]+)\/folder$/);
    if (m) {
      const folder = { id: id(), name };
      world.folders.set(m[1], [...world.folders.get(m[1]) ?? [], folder]);
      world.lists.set(folder.id, []);
      world.views.set(folder.id, []);
      return json({ id: folder.id });
    }
    m = path.match(/^\/folder\/([^/]+)\/list$/);
    if (m && world.lists.has(m[1])) {
      const list = { id: id(), name };
      world.lists.get(m[1])!.push(list);
      world.tasks.set(list.id, []);
      return json({ id: list.id });
    }
    m = path.match(/^\/list\/([^/]+)\/task$/);
    if (m && world.tasks.has(m[1])) {
      const task: TaskRec = { id: id(), name, checklists: [], dependencies: [] };
      world.tasks.get(m[1])!.push(task);
      return json({ id: task.id });
    }
    m = path.match(/^\/task\/([^/]+)\/checklist$/);
    if (m && findTask(m[1])) {
      const checklist = { id: id(), name, items: [] };
      findTask(m[1])!.checklists.push(checklist);
      return json({ checklist });
    }
    m = path.match(/^\/checklist\/([^/]+)\/checklist_item$/);
    const checklist = m &&
      allTasks().flatMap((t) => t.checklists).find((c) => c.id === m![1]);
    if (checklist) {
      checklist.items.push({ id: id(), name });
      return json({ checklist });
    }
    m = path.match(/^\/task\/([^/]+)\/dependency$/);
    if (m && findTask(m[1]) && findTask(String(body?.depends_on))) {
      findTask(m[1])!.dependencies.push({ task_id: m[1], depends_on: String(body?.depends_on) });
      return json({});
    }
    m = path.match(/^\/folder\/([^/]+)\/view$/);
    if (m && world.views.has(m[1])) {
      const error = viewBodyError(body);
      if (error) return Response.json({ err: error, ECODE: "VIEW_400" }, { status: 400 });
      const view = { id: id(), name, type: String(body?.type) };
      world.views.get(m[1])!.push(view);
      return json({ view });
    }
    return notFound();
  };

  const fetchFn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v2/, "") + url.search;
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get("Authorization"),
    };
    calls.push(call);
    const postIndex = call.method === "POST" ? posts++ : -1;
    const overridden = opts.override?.(call, postIndex);
    if (overridden instanceof Error) return Promise.reject(overridden);
    if (overridden) return Promise.resolve(overridden);
    if (call.method !== "POST") return Promise.resolve(read(path));
    const res = create(path, call.body);
    const after = res.ok ? opts.afterCommit?.(call, postIndex) : undefined;
    if (after instanceof Error) return Promise.reject(after);
    return Promise.resolve(after ?? res);
  };
  return {
    fetch: fetchFn as typeof fetch,
    calls,
    world,
    posts: () => calls.filter((c) => c.method === "POST"),
    /** Makes a create the fake answered without making, as a request that lands late would. */
    commit: (call: Call) => create(call.path, call.body),
  };
}

/** How many of each record the fake holds. */
function totals(world: World): Record<string, number> {
  const tasks = [...world.tasks.values()].flat();
  const checklists = tasks.flatMap((t) => t.checklists);
  return {
    folders: [...world.folders.values()].flat().length,
    lists: [...world.lists.values()].flat().length,
    tasks: tasks.length,
    checklists: checklists.length,
    items: checklists.flatMap((c) => c.items).length,
    dependencies: tasks.flatMap((t) => t.dependencies).length,
    views: [...world.views.values()].flat().length,
  };
}

function story(slug: string, checklist?: string[]) {
  return {
    slug,
    title: `Title ${slug}`,
    description: `About ${slug}`,
    status: "Backlog",
    ...(checklist ? { checklist } : {}),
  };
}

function sampleBoard(): Record<string, unknown> {
  return {
    folder: "Vision and Action Team",
    epics: [
      { slug: "money", name: "Epic: Money", stories: [story("a", ["one", "two"]), story("b")] },
      { slug: "building", name: "Epic: Building", stories: [story("c", ["three"])] },
    ],
    dependencies: [
      { storySlug: "b", dependsOnSlug: "a" },
      { storySlug: "c", dependsOnSlug: "a" },
    ],
  };
}

// Folder 1 + Lists 2 + Tasks 3 + Checklists 2 + items 3 + Dependencies 2 + Board view 1
const FULL_CREATES = 14;
const FULL_TOTALS = {
  folders: 1,
  lists: 2,
  tasks: 3,
  checklists: 2,
  items: 3,
  dependencies: 2,
  views: 1,
};

async function makeHome(
  board: unknown = sampleBoard(),
  token: string | null = TOKEN,
  mode = 0o600,
): Promise<{ home: string; dir: string }> {
  const home = await Deno.makeTempDir({ prefix: "clc-clickup-" });
  const dir = `${home}${DATA_DIR_SUFFIX}`;
  await Deno.mkdir(dir, { recursive: true });
  if (board !== null) {
    await Deno.writeTextFile(
      `${dir}/${BOARD_FILE}`,
      typeof board === "string" ? board : JSON.stringify(board),
    );
  }
  if (token !== null) {
    await Deno.writeTextFile(`${dir}/${TOKEN_FILE}`, `${token}\n`);
    await Deno.chmod(`${dir}/${TOKEN_FILE}`, mode);
  }
  return { home, dir };
}

interface Harness {
  deps: Deps;
  out: string[];
  err: string[];
  sleeps: number[];
}

function harness(home: string, fetchFn: typeof fetch, env: Record<string, string> = {}): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const vars: Record<string, string> = { HOME: home, ...env };
  return {
    out,
    err,
    sleeps,
    deps: {
      env: (name) => vars[name],
      fetch: fetchFn,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
      sleep: (ms) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
      minIntervalMs: 0,
    },
  };
}

async function readState(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await Deno.readTextFile(`${dir}/${STATE_FILE}`));
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

function assertNoToken(h: Harness): void {
  for (const line of [...h.out, ...h.err]) assert(!line.includes(TOKEN), `token leaked: ${line}`);
}

// ---------- dry-run and apply ----------

Deno.test("dry-run is the default: reads only, previews every create, writes nothing", async () => {
  for (const args of [[], ["--dry-run"]]) {
    const { home, dir } = await makeHome();
    const api = fakeClickUp();
    const h = harness(home, api.fetch);
    assertEquals(await run(args, h.deps), EXIT_OK);
    assertEquals(api.posts().length, 0);
    assertEquals(api.calls.map((c) => c.method), ["GET", "GET"]);
    assertEquals(await exists(`${dir}/${STATE_FILE}`), false);
    assertStringIncludes(h.out.join("\n"), `${FULL_CREATES} to create (nothing written)`);
    assertStringIncludes(h.out.join("\n"), 'Dependency "Title b" waits on "Title a"');
    assertNoToken(h);
  }
});

Deno.test("--apply creates every entity, records ids, and sends the token as the header", async () => {
  const { home, dir } = await makeHome();
  const api = fakeClickUp();
  const h = harness(home, api.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_OK);
  const posts = api.posts();
  assertEquals(posts.length, FULL_CREATES);
  assert(api.calls.every((c) => c.auth === TOKEN));
  assertEquals(posts[0], {
    method: "POST",
    path: "/space/S1/folder",
    body: { name: "Vision and Action Team" },
    auth: TOKEN,
  });
  const task = posts.find((p) => p.body?.name === "Title a" && p.path.endsWith("/task"));
  // The Space's own spelling of the status is sent, whatever case the JSON used.
  assertEquals(task?.body, { name: "Title a", description: "About a", status: "backlog" });
  const view = posts.at(-1)!;
  assertEquals(view.path, "/folder/id1/view");
  assertEquals(view.body?.type, "board");
  // ClickUp v2 requires divide.collapsed to be an array of strings; [] is an undivided view.
  assertEquals(view.body?.divide, { field: null, dir: null, collapsed: [] });
  assertEquals(totals(api.world), FULL_TOTALS);

  const state = await readState(dir);
  assertEquals(state.workspaceId, "W1");
  assertEquals(state.spaceId, "S1");
  assertEquals(state.folderId, "id1");
  assertEquals(Object.keys(state.tasks as object).sort(), ["a", "b", "c"]);
  assertEquals(Object.keys((state.checklistItems as Record<string, object>).a), ["one", "two"]);
  assertEquals(state.dependencies, ["b->a", "c->a"]);
  const dep = posts.find((p) => p.path.endsWith("/dependency"))!;
  const tasks = state.tasks as Record<string, string>;
  assertEquals(dep.path, `/task/${tasks.b}/dependency`);
  assertEquals(dep.body, { depends_on: tasks.a });
  assertEquals(await exists(`${dir}/${STATE_FILE}.tmp`), false);
  assertNoToken(h);
});

Deno.test("re-running --apply on a complete board creates nothing", async () => {
  const { home } = await makeHome();
  const api = fakeClickUp();
  assertEquals(await run(["--apply"], harness(home, api.fetch).deps), EXIT_OK);
  const again = fakeClickUp();
  const h = harness(home, again.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_OK);
  assertEquals(again.posts().length, 0);
  assertStringIncludes(h.out.join("\n"), "up to date");
  const dry = harness(home, fakeClickUp().fetch);
  assertEquals(await run([], dry.deps), EXIT_OK);
  assertStringIncludes(dry.out.join("\n"), "up to date");
});

Deno.test("a second --apply is refused while one is running, so the board is created once", async () => {
  const { home } = await makeHome();
  const api = fakeClickUp();
  // Hold the first run at its first GET: by then it has read the empty state record.
  let atFirstGet = () => {};
  const reached = new Promise<void>((resolve) => atFirstGet = resolve);
  let letGo = () => {};
  const gate = new Promise<void>((resolve) => letGo = resolve);
  const paused = (async (input: string | URL | Request, init?: RequestInit) => {
    atFirstGet();
    await gate;
    return await api.fetch(input, init);
  }) as typeof fetch;
  const h1 = harness(home, paused);
  const first = run(["--apply"], h1.deps);
  await reached;

  const overlapping = fakeClickUp({ world: api.world });
  const h2 = harness(home, overlapping.fetch);
  const code = await run(["--apply"], h2.deps);
  // A dry-run writes nothing, so it does not wait for the running --apply.
  const dry = harness(home, fakeClickUp({ world: api.world }).fetch);
  const dryCode = await run([], dry.deps);
  letGo();
  assertEquals(await first, EXIT_OK, h1.err.join("\n"));

  assertEquals(code, EXIT_REFUSED);
  assertStringIncludes(h2.err.join("\n"), "another --apply is running for this board");
  assertEquals(overlapping.calls.length, 0);
  assertEquals(dryCode, EXIT_OK, dry.err.join("\n"));
  assertEquals(totals(api.world), FULL_TOTALS);

  // The lock went with the first run: the next one reads the finished state record.
  const again = fakeClickUp({ world: api.world });
  const h3 = harness(home, again.fetch);
  assertEquals(await run(["--apply"], h3.deps), EXIT_OK, h3.err.join("\n"));
  assertEquals(again.posts().length, 0);
});

Deno.test("another process's --apply lock is respected, and goes when that process is killed", async () => {
  const { home, dir } = await makeHome();
  const holder = new Deno.Command("deno", {
    args: [
      "eval",
      `const f = await Deno.open(${JSON.stringify(dir)}); await f.tryLock(true); ` +
      `console.log("held"); setInterval(() => {}, 1000);`,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = holder.stdout.getReader();
  try {
    assertStringIncludes(new TextDecoder().decode((await reader.read()).value), "held");
    const blocked = fakeClickUp();
    const h = harness(home, blocked.fetch);
    assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
    assertStringIncludes(h.err.join("\n"), "another --apply is running for this board");
    assertEquals(blocked.calls.length, 0);
    assertEquals(await exists(`${dir}/${STATE_FILE}`), false);
  } finally {
    holder.kill("SIGKILL");
    await holder.status;
    await reader.cancel();
  }
  const api = fakeClickUp();
  const h = harness(home, api.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_OK, h.err.join("\n"));
  assertEquals(totals(api.world), FULL_TOTALS);
});

Deno.test("appended stories and checklist items are the only things created later", async () => {
  const { home, dir } = await makeHome();
  const first = fakeClickUp();
  assertEquals(await run(["--apply"], harness(home, first.fetch).deps), EXIT_OK);
  const board = sampleBoard();
  const epics = board.epics as { stories: unknown[] }[];
  (epics[0].stories[0] as { checklist: string[] }).checklist.push("four");
  epics[1].stories.push(story("d"));
  (board.dependencies as unknown[]).push({ storySlug: "d", dependsOnSlug: "c" });
  await Deno.writeTextFile(`${dir}/${BOARD_FILE}`, JSON.stringify(board));
  const api = fakeClickUp({ world: first.world });
  assertEquals(await run(["--apply"], harness(home, api.fetch).deps), EXIT_OK);
  const state = await readState(dir);
  const tasks = state.tasks as Record<string, string>;
  const checklists = state.checklists as Record<string, string>;
  assertEquals(api.posts().map((p) => p.path), [
    `/checklist/${checklists.a}/checklist_item`,
    `/list/${(state.lists as Record<string, string>).building}/task`,
    `/task/${tasks.d}/dependency`,
  ]);
});

Deno.test("a create ClickUp refused with a 4xx is not left pending; the re-run creates it", async () => {
  const { home, dir } = await makeHome();
  const failing = fakeClickUp({
    override: (_c, i) => i === 5 ? Response.json({ err: "bad" }, { status: 400 }) : undefined,
  });
  const h = harness(home, failing.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "HTTP 400");
  assertStringIncludes(h.err.join("\n"), "was not created; re-run --apply to continue");
  const partial = await readState(dir);
  assertEquals(Object.keys(partial.tasks as object), ["a"]);
  assertEquals(partial.pending, undefined);

  const resume = fakeClickUp({ world: failing.world });
  assertEquals(await run(["--apply"], harness(home, resume.fetch).deps), EXIT_OK);
  // 5 creates succeeded before the failure; the re-run makes exactly the rest.
  assertEquals(resume.posts().length, FULL_CREATES - 5);
  assertEquals(totals(failing.world), FULL_TOTALS);
});

Deno.test("an unknown result stays pending until ClickUp shows the record or the operator settles it", async () => {
  const { home, dir } = await makeHome();
  const failing = fakeClickUp({
    override: (_c, i) => i === 5 ? new Response("boom", { status: 500 }) : undefined,
  });
  const h = harness(home, failing.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "HTTP 500");
  assertStringIncludes(h.err.join("\n"), "is unknown, so it stays marked pending");
  assertEquals(((await readState(dir)).pending as Record<string, unknown>).kind, "checklistItem");

  // ClickUp shows nothing new: the create stays pending and nothing is sent again.
  for (const args of [["--apply"], []]) {
    const again = fakeClickUp({ world: failing.world });
    const h2 = harness(home, again.fetch);
    assertEquals(await run(args, h2.deps), EXIT_REFUSED);
    assertStringIncludes(h2.err.join("\n"), "shows no record of it made since then");
    assertStringIncludes(h2.err.join("\n"), "--apply --resolve-pending=none");
    assertEquals(again.posts().length, 0);
  }
  assert((await readState(dir)).pending !== undefined);

  // Once the operator has confirmed it is not in ClickUp, the re-run creates it.
  const resume = fakeClickUp({ world: failing.world });
  const h3 = harness(home, resume.fetch);
  assertEquals(await run(["--apply", "--resolve-pending=none"], h3.deps), EXIT_OK);
  assertStringIncludes(h3.out.join("\n"), "confirmed absent from ClickUp; it will be created");
  assertEquals(resume.posts().length, FULL_CREATES - 5);
  assertEquals(totals(failing.world), FULL_TOTALS);
  assertEquals((await readState(dir)).pending, undefined);
});

Deno.test("a create that becomes visible after the first recovery read is recorded, not sent twice", async () => {
  const { home, dir } = await makeHome();
  let lost: Parameters<ReturnType<typeof fakeClickUp>["commit"]>[0] | undefined;
  const first = fakeClickUp({
    override: (c, i) => {
      if (i !== 2) return undefined;
      lost = c;
      return new Error("connection reset");
    },
  });
  assertEquals(await run(["--apply"], harness(home, first.fetch).deps), EXIT_REFUSED);

  // The original request has not landed yet: the first recovery read finds nothing.
  const early = fakeClickUp({ world: first.world });
  const h = harness(home, early.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "may still be completing, so it stays pending");
  assertEquals(early.posts().length, 0);

  // It lands; the next run records it and never sends a second Task create.
  first.commit(lost!);
  const resume = fakeClickUp({ world: first.world });
  const h2 = harness(home, resume.fetch);
  assertEquals(await run(["--apply"], h2.deps), EXIT_OK, h2.err.join("\n"));
  assertStringIncludes(h2.out.join("\n"), 'found Task "Title a"');
  // The lost request was sent once and landed late; nothing was sent a second time.
  assertEquals(first.posts().length + resume.posts().length, FULL_CREATES);
  assertEquals(resume.posts().filter((c) => c.body?.name === "Title a").length, 0);
  assertEquals(totals(first.world), FULL_TOTALS);
  assertEquals((await readState(dir)).pending, undefined);
});

Deno.test("a create ClickUp made whose response was lost is found and recorded, never sent twice", async () => {
  for (let lost = 0; lost < FULL_CREATES; lost++) {
    const { home, dir } = await makeHome();
    const first = fakeClickUp({
      afterCommit: (_c, i) => i === lost ? new Error("connection reset") : undefined,
    });
    const h = harness(home, first.fetch);
    assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED, `lost=${lost}`);
    assertStringIncludes(h.err.join("\n"), "stays marked pending");
    assert((await readState(dir)).pending !== undefined, `lost=${lost}`);

    const resume = fakeClickUp({ world: first.world });
    const h2 = harness(home, resume.fetch);
    assertEquals(await run(["--apply"], h2.deps), EXIT_OK, `lost=${lost}: ${h2.err}`);
    assertStringIncludes(h2.out.join("\n"), "already in ClickUp, so it is not created again");
    assertEquals(first.posts().length + resume.posts().length, FULL_CREATES, `lost=${lost}`);
    assertEquals(totals(first.world), FULL_TOTALS, `lost=${lost}`);
    assertEquals((await readState(dir)).pending, undefined);

    const again = fakeClickUp({ world: first.world });
    assertEquals(await run(["--apply"], harness(home, again.fetch).deps), EXIT_OK);
    assertEquals(again.posts().length, 0, `lost=${lost}`);
  }
});

Deno.test("a state write that fails after a create leaves it pending; the re-run records it", async () => {
  const { home, dir } = await makeHome();
  const tmp = `${dir}/${STATE_FILE}.tmp`;
  // A directory where the state's temp file goes makes the write after the Task create fail.
  const api = fakeClickUp({
    afterCommit: (_c, i) => {
      if (i === 2) Deno.mkdirSync(tmp);
      return undefined;
    },
  });
  const h = harness(home, api.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "cannot write the state record");
  assertStringIncludes(h.err.join("\n"), 'ClickUp created Task "Title a"');
  assertStringIncludes(h.err.join("\n"), "the record still marks it pending");
  const saved = await Deno.readTextFile(`${dir}/${STATE_FILE}`);
  const pending = JSON.parse(saved).pending as Record<string, unknown>;
  assertEquals([pending.kind, pending.slug], ["task", "a"]);
  await Deno.remove(tmp);

  // A dry-run checks ClickUp but writes nothing.
  const dry = fakeClickUp({ world: api.world });
  const hd = harness(home, dry.fetch);
  assertEquals(await run([], hd.deps), EXIT_OK);
  assertStringIncludes(hd.out.join("\n"), '[dry-run] found Task "Title a"');
  assertEquals(dry.posts().length, 0);
  assertEquals(await Deno.readTextFile(`${dir}/${STATE_FILE}`), saved);

  const resume = fakeClickUp({ world: api.world });
  assertEquals(await run(["--apply"], harness(home, resume.fetch).deps), EXIT_OK);
  assertEquals(api.posts().length + resume.posts().length, FULL_CREATES);
  assertEquals(totals(api.world), FULL_TOTALS);
});

Deno.test("a record of the same name that was already there is never taken for a pending create", async () => {
  const { home, dir } = await makeHome();
  const api = fakeClickUp({
    // The process stops with the Folder create saved as pending but never sent.
    override: (_c, i) => i === 0 ? new Error("killed before sending") : undefined,
  });
  api.world.folders.set("S1", [{ id: "old", name: "Vision and Action Team" }]);
  api.world.lists.set("old", []);
  api.world.views.set("old", []);
  assertEquals(await run(["--apply"], harness(home, api.fetch).deps), EXIT_REFUSED);
  const pending = (await readState(dir)).pending as Record<string, unknown>;
  assertEquals(pending.existing, ["old"]);

  const again = fakeClickUp({ world: api.world });
  const h = harness(home, again.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "ignored 1 record(s) of that name");
  assertEquals(again.posts().length, 0);

  // Naming it is refused too: it was there before the create was sent.
  const before = await Deno.readTextFile(`${dir}/${STATE_FILE}`);
  const named = fakeClickUp({ world: api.world });
  const hn = harness(home, named.fetch);
  assertEquals(await run(["--apply", "--resolve-pending=old"], hn.deps), EXIT_INVALID);
  assertStringIncludes(
    hn.err.join("\n"),
    "made since the create was sent (new matching ids: none)",
  );
  assertEquals(named.posts().length, 0);
  assertEquals(await Deno.readTextFile(`${dir}/${STATE_FILE}`), before);

  // Once the operator confirms nothing was created, the board goes into a new Folder and the old
  // one is left untouched.
  const resume = fakeClickUp({ world: api.world });
  assertEquals(
    await run(["--apply", "--resolve-pending=none"], harness(home, resume.fetch).deps),
    EXIT_OK,
  );
  assertEquals(api.world.lists.get("old"), []);
  const state = await readState(dir);
  assert(state.folderId !== "old");
  assertEquals(api.world.lists.get(state.folderId as string)!.length, 2);
});

/** Stops a first run before Checklist item "two", then adds one by hand under that name. */
async function handMadeItemTwo() {
  const { home, dir } = await makeHome();
  const first = fakeClickUp({
    override: (_c, i) => i === 5 ? Response.json({ err: "bad" }, { status: 400 }) : undefined,
  });
  assertEquals(await run(["--apply"], harness(home, first.fetch).deps), EXIT_REFUSED);
  const checklist = [...first.world.tasks.values()].flat()[0].checklists[0];
  checklist.items.push({ id: "old", name: "two" });
  const savedTwo = async () =>
    ((await readState(dir)).checklistItems as Record<string, Record<string, string>>).a.two;
  return { home, dir, world: first.world, checklist, savedTwo };
}

Deno.test("a new Checklist item is told from an older one of its name in either order", async () => {
  for (const newestFirst of [true, false]) {
    const { home, world, checklist, savedTwo } = await handMadeItemTwo();
    const api = fakeClickUp({
      world,
      afterCommit: (_c, i) => {
        if (i !== 0) return undefined;
        const items = newestFirst ? checklist.items.toReversed() : checklist.items;
        return Response.json({ checklist: { ...checklist, items } });
      },
    });
    const h = harness(home, api.fetch);
    assertEquals(await run(["--apply"], h.deps), EXIT_OK, h.err.join("\n"));
    const created = checklist.items.filter((i) => i.name === "two" && i.id !== "old");
    assertEquals(created.length, 1);
    assertEquals(await savedTwo(), created[0].id, `newestFirst=${newestFirst}`);
  }
});

Deno.test("a Checklist item answer that does not single out the new item stays pending", async () => {
  const answers: ((items: Rec[]) => Rec[])[] = [
    (items) => items.filter((i) => i.id === "old"),
    (items) => [...items, { id: "other", name: "two" }],
  ];
  for (const answer of answers) {
    const { home, dir, world, checklist, savedTwo } = await handMadeItemTwo();
    const api = fakeClickUp({
      world,
      afterCommit: (_c, i) =>
        i === 0
          ? Response.json({ checklist: { ...checklist, items: answer(checklist.items) } })
          : undefined,
    });
    const h = harness(home, api.fetch);
    assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
    assertStringIncludes(h.err.join("\n"), "does not single out the new item");
    assertStringIncludes(h.err.join("\n"), "stays marked pending");
    assertEquals(api.posts().length, 1);
    const pending = (await readState(dir)).pending as Record<string, unknown>;
    assertEquals([pending.kind, pending.existing], ["checklistItem", ["old"]]);
    assertEquals(await savedTwo(), undefined);

    // ClickUp itself holds exactly one new item, so the next run records that one.
    const resume = fakeClickUp({ world });
    const h2 = harness(home, resume.fetch);
    assertEquals(await run(["--apply"], h2.deps), EXIT_OK, h2.err.join("\n"));
    assertEquals(resume.posts().filter((c) => c.body?.name === "two").length, 0);
    assertEquals(await savedTwo(), checklist.items.at(-1)!.id);
  }
});

Deno.test("a view named Board that is not a board view is never taken for the Board view", async () => {
  const { home, dir } = await makeHome();
  const first = fakeClickUp({
    override: (_c, i) => i === FULL_CREATES - 1 ? new Error("connection reset") : undefined,
  });
  assertEquals(await run(["--apply"], harness(home, first.fetch).deps), EXIT_REFUSED);
  const folderId = (await readState(dir)).folderId as string;
  first.world.views.get(folderId)!.push({ id: "listview", name: "Board", type: "list" } as never);

  const again = fakeClickUp({ world: first.world });
  const h = harness(home, again.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "shows no record of it made since then");
  // Naming the list view is refused as well: it is not a match.
  const named = harness(home, fakeClickUp({ world: first.world }).fetch);
  assertEquals(await run(["--apply", "--resolve-pending=listview"], named.deps), EXIT_INVALID);
  assertEquals((await readState(dir)).boardViewId, undefined);
});

Deno.test("several new matching records refuse until the operator names the right one", async () => {
  const { home, dir } = await makeHome();
  const first = fakeClickUp({
    afterCommit: (_c, i) => i === 0 ? new Error("connection reset") : undefined,
  });
  assertEquals(await run(["--apply"], harness(home, first.fetch).deps), EXIT_REFUSED);
  first.world.folders.get("S1")!.push({ id: "copy", name: "Vision and Action Team" });
  first.world.lists.set("copy", []);

  const again = fakeClickUp({ world: first.world });
  const h = harness(home, again.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "2 records of that name made since then (ids id1, copy)");
  assertStringIncludes(h.err.join("\n"), "Check each one in ClickUp");
  assertStringIncludes(h.err.join("\n"), "only after you have confirmed it is a duplicate");
  assertEquals(again.posts().length, 0);

  // "none" is refused while new matches exist, and so is an id that matches nothing.
  const none = harness(home, fakeClickUp({ world: first.world }).fetch);
  assertEquals(await run(["--apply", "--resolve-pending=none"], none.deps), EXIT_REFUSED);
  assertStringIncludes(none.err.join("\n"), "pass the one this tool created");
  const wrong = harness(home, fakeClickUp({ world: first.world }).fetch);
  assertEquals(await run(["--apply", "--resolve-pending=nope"], wrong.deps), EXIT_INVALID);
  assertEquals(((await readState(dir)).pending as Record<string, unknown>).kind, "folder");

  const resume = fakeClickUp({ world: first.world });
  const h2 = harness(home, resume.fetch);
  assertEquals(await run(["--apply", "--resolve-pending=id1"], h2.deps), EXIT_OK);
  assertStringIncludes(h2.out.join("\n"), "as ClickUp id id1");
  assertEquals((await readState(dir)).folderId, "id1");
  assertEquals(first.world.lists.get("copy"), []);
  assertEquals(first.world.lists.get("id1")!.length, 2);
});

Deno.test("slugs and checklist items named like Object properties are created and resumed", async () => {
  const items = ["constructor", "toString", "__proto__", "hasOwnProperty"];
  const board = {
    folder: "Team",
    epics: [{
      slug: "constructor",
      name: "Epic: Constructor",
      stories: [story("constructor", items), story("valueof")],
    }],
    dependencies: [{ storySlug: "valueof", dependsOnSlug: "constructor" }],
  };
  // Folder 1 + List 1 + Tasks 2 + Checklist 1 + items 4 + Dependency 1 + Board view 1
  const creates = 11;
  const { home, dir } = await makeHome(board);
  const dry = harness(home, fakeClickUp().fetch);
  assertEquals(await run([], dry.deps), EXIT_OK);
  assertStringIncludes(dry.out.join("\n"), `${creates} to create`);

  // Fail the "toString" item after the "constructor" item is saved, then resume.
  const first = fakeClickUp({
    override: (_c, i) => i === 5 ? Response.json({ err: "bad" }, { status: 400 }) : undefined,
  });
  assertEquals(await run(["--apply"], harness(home, first.fetch).deps), EXIT_REFUSED);
  const partial = await readState(dir);
  assertEquals(Object.keys(partial.lists as object), ["constructor"]);
  assertEquals(
    Object.keys((partial.checklistItems as Record<string, object>).constructor),
    ["constructor"],
  );

  const resume = fakeClickUp({ world: first.world });
  const h = harness(home, resume.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_OK, h.err.join("\n"));
  assertEquals(resume.posts().length, creates - 5);
  const t = totals(first.world);
  assertEquals([t.lists, t.tasks, t.items, t.dependencies, t.views], [1, 2, 4, 1, 1]);
  const state = await readState(dir);
  const saved = (state.checklistItems as Record<string, Record<string, string>>).constructor;
  assertEquals(Object.keys(saved).sort(), [...items].sort());
  assert(Object.values(saved).every((id) => /^id\d+$/.test(id)));

  const again = fakeClickUp({ world: first.world });
  assertEquals(await run(["--apply"], harness(home, again.fetch).deps), EXIT_OK);
  assertEquals(again.posts().length, 0);
});

Deno.test("requests are paced to stay under ClickUp's 100-per-minute limit", async () => {
  const { home } = await makeHome();
  const api = fakeClickUp();
  const h = harness(home, api.fetch);
  h.deps.minIntervalMs = 650;
  assertEquals(await run(["--apply"], h.deps), EXIT_OK);
  // Every request after the first waits: 2 lookups, a read before each create but the 2
  // dependencies, and the creates.
  assertEquals(api.calls.length, 2 + (FULL_CREATES - 2) + FULL_CREATES);
  assertEquals(h.sleeps.length, api.calls.length - 1);
  assert(h.sleeps.every((ms) => ms === 650));
});

// ---------- invalid input fails closed (exit 1) ----------

function boardWith(change: (b: Record<string, unknown>) => void): Record<string, unknown> {
  const b = sampleBoard();
  change(b);
  return b;
}

const INVALID_BOARDS: [string, unknown, string][] = [
  [
    "duplicate story slug",
    boardWith((b) => {
      (b.epics as { stories: unknown[] }[])[1].stories.push(story("a"));
    }),
    'duplicate slug "a"',
  ],
  [
    "duplicate epic slug",
    boardWith((b) => {
      (b.epics as Record<string, unknown>[])[1].slug = "money";
    }),
    'duplicate slug "money"',
  ],
  [
    "duplicate List name",
    boardWith((b) => {
      (b.epics as Record<string, unknown>[])[1].name = "Epic: Money";
    }),
    "duplicate List name",
  ],
  [
    "missing dependency target",
    boardWith((b) => {
      b.dependencies = [{ storySlug: "b", dependsOnSlug: "zzz" }];
    }),
    '"zzz" names no story',
  ],
  [
    "self-loop",
    boardWith((b) => {
      b.dependencies = [{ storySlug: "a", dependsOnSlug: "a" }];
    }),
    "cannot depend on itself",
  ],
  [
    "duplicate dependency",
    boardWith((b) => {
      b.dependencies = [{ storySlug: "b", dependsOnSlug: "a" }, {
        storySlug: "b",
        dependsOnSlug: "a",
      }];
    }),
    "duplicate dependency b->a",
  ],
  [
    "unknown key (typo)",
    boardWith((b) => {
      b.dependencies = [{ storySlug: "b", dependsOn: "a" }];
    }),
    'unknown key "dependsOn"',
  ],
  [
    "bad slug",
    boardWith((b) => {
      (b.epics as { stories: Record<string, unknown>[] }[])[0].stories[1].slug = "Not A Slug";
    }),
    "kebab-case",
  ],
  [
    "empty description",
    boardWith((b) => {
      (b.epics as { stories: Record<string, unknown>[] }[])[0].stories[1].description = "";
    }),
    "board.epics[0].stories[1].description: must be a non-empty string",
  ],
  [
    "blank description",
    boardWith((b) => {
      (b.epics as { stories: Record<string, unknown>[] }[])[0].stories[1].description = " \n\t";
    }),
    "board.epics[0].stories[1].description: must be a non-empty string",
  ],
  [
    "duplicate checklist item",
    boardWith((b) => {
      (b.epics as { stories: Record<string, unknown>[] }[])[0].stories[0].checklist = ["x", "x"];
    }),
    'duplicate item "x"',
  ],
  [
    "missing folder",
    boardWith((b) => {
      delete b.folder;
    }),
    "board.folder",
  ],
  [
    "missing dependencies array",
    boardWith((b) => {
      delete b.dependencies;
    }),
    "board.dependencies",
  ],
  [
    "empty epics",
    boardWith((b) => {
      b.epics = [];
    }),
    "board.epics",
  ],
  ["not an object", [], "top level"],
  ["not JSON", "{ nope", "not valid JSON"],
];

for (const [name, board, expected] of INVALID_BOARDS) {
  Deno.test(`invalid board fails closed before any API call: ${name}`, async () => {
    const { home, dir } = await makeHome(board);
    const api = fakeClickUp();
    const h = harness(home, api.fetch);
    assertEquals(await run(["--apply"], h.deps), EXIT_INVALID);
    assertStringIncludes(h.err.join("\n"), expected);
    assertEquals(api.calls.length, 0);
    assertEquals(await exists(`${dir}/${STATE_FILE}`), false);
  });
}

Deno.test("a status the Space lacks fails closed before any write", async () => {
  const { home } = await makeHome(boardWith((b) => {
    (b.epics as { stories: Record<string, unknown>[] }[])[0].stories[0].status = "Someday";
  }));
  const api = fakeClickUp();
  const h = harness(home, api.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_INVALID);
  assertStringIncludes(h.err.join("\n"), '"Someday" is not set on Space');
  assertEquals(api.posts().length, 0);
});

Deno.test("Workspace and Space selection fails closed when ambiguous or unmatched", async () => {
  const two = [{ id: "S1", name: "One", statuses: SPACE_STATUSES }, {
    id: "S2",
    name: "Two",
    statuses: SPACE_STATUSES,
  }];
  const cases: [Record<string, unknown>, FakeOptions, number, string][] = [
    [sampleBoard(), { spaces: two }, EXIT_INVALID, 'add "space"'],
    [boardWith((b) => b.space = "Two"), { spaces: two }, EXIT_OK, ""],
    [boardWith((b) => b.space = "Nope"), {}, EXIT_INVALID, 'no space named "Nope"'],
    [
      sampleBoard(),
      {
        teams: [{ id: "W1", name: "A" }, { id: "W2", name: "B" }],
      },
      EXIT_INVALID,
      'add "workspace"',
    ],
    [
      boardWith((b) => b.workspace = "B"),
      {
        teams: [{ id: "W1", name: "A" }, { id: "W2", name: "B" }],
      },
      EXIT_OK,
      "",
    ],
  ];
  for (const [board, opts, code, expected] of cases) {
    const { home } = await makeHome(board);
    const api = fakeClickUp(opts);
    const h = harness(home, api.fetch);
    assertEquals(await run([], h.deps), code, expected);
    if (expected) assertStringIncludes(h.err.join("\n"), expected);
    assertEquals(api.posts().length, 0);
  }
});

Deno.test("a state record from another Space fails closed", async () => {
  const { home, dir } = await makeHome();
  await Deno.writeTextFile(
    `${dir}/${STATE_FILE}`,
    JSON.stringify({
      version: 1,
      spaceId: "OTHER",
      lists: {},
      tasks: {},
      checklists: {},
      checklistItems: {},
      dependencies: [],
    }),
  );
  const api = fakeClickUp();
  const h = harness(home, api.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_INVALID);
  assertStringIncludes(h.err.join("\n"), "belongs to Space OTHER");
  assertEquals(api.posts().length, 0);
});

Deno.test("flags: unknown, malformed and conflicting flags are refused; --help prints usage", async () => {
  const { home } = await makeHome();
  for (
    const args of [
      ["--apply=yes"],
      ["--force"],
      ["--apply", "--dry-run"],
      ["apply"],
      ["--resolve-pending=none"],
      ["--apply", "--resolve-pending="],
      ["--apply", "--resolve-pending=none"],
    ]
  ) {
    const api = fakeClickUp();
    const h = harness(home, api.fetch);
    assertEquals(await run(args, h.deps), EXIT_INVALID, args.join(" "));
    assertEquals(api.calls.length, 0);
  }
  for (const flag of ["--help", "-h"]) {
    const h = harness(home, fakeClickUp().fetch);
    assertEquals(await run([flag], h.deps), EXIT_OK);
    assertStringIncludes(h.out.join("\n"), "Usage: deno task clc:clickup-setup");
  }
});

// ---------- refusals (exit 2) ----------

Deno.test("credentials: a missing token refuses before any API call", async () => {
  const { home } = await makeHome(sampleBoard(), null);
  const api = fakeClickUp();
  const h = harness(home, api.fetch);
  assertEquals(await run([], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "no ClickUp token");
  assertEquals(api.calls.length, 0);
});

Deno.test("credentials: a token file other users can read is refused", async () => {
  const { home } = await makeHome(sampleBoard(), TOKEN, 0o644);
  const api = fakeClickUp();
  const h = harness(home, api.fetch);
  assertEquals(await run([], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "chmod 600");
  assertEquals(api.calls.length, 0);
  assertNoToken(h);
});

Deno.test("credentials: an empty token file or a token with spaces is refused", async () => {
  for (const token of ["", "pk_a b"]) {
    const { home } = await makeHome(sampleBoard(), token);
    const api = fakeClickUp();
    const h = harness(home, api.fetch);
    assertEquals(await run([], h.deps), EXIT_REFUSED);
    assertEquals(api.calls.length, 0);
  }
});

Deno.test("credentials: CLICKUP_API_TOKEN wins over the file", async () => {
  const { home } = await makeHome(sampleBoard(), null);
  const api = fakeClickUp();
  const h = harness(home, api.fetch, { CLICKUP_API_TOKEN: ` ${TOKEN} ` });
  assertEquals(await run([], h.deps), EXIT_OK);
  assert(api.calls.every((c) => c.auth === TOKEN));
  assertNoToken(h);
});

Deno.test("credentials: the token is redacted even when ClickUp or the network echoes it", async () => {
  const cases: FakeOptions["override"][] = [
    () => Response.json({ err: `Token invalid: ${TOKEN}`, ECODE: "OAUTH_025" }, { status: 401 }),
  ];
  for (const override of cases) {
    const { home } = await makeHome();
    const h = harness(home, fakeClickUp({ override }).fetch);
    assertEquals(await run([], h.deps), EXIT_REFUSED);
    assertStringIncludes(h.err.join("\n"), "HTTP 401 (Token invalid: [REDACTED] OAUTH_025)");
    assertNoToken(h);
  }
  const { home } = await makeHome();
  const throwing = (() => Promise.reject(new Error(`socket closed for ${TOKEN}`))) as typeof fetch;
  const h = harness(home, throwing);
  assertEquals(await run([], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "could not reach ClickUp");
  assertNoToken(h);
});

Deno.test("API: non-2xx, unparseable and id-less responses refuse", async () => {
  const cases: [FakeOptions, string[], string][] = [
    [
      { override: (c) => c.path === "/team" ? new Response("x", { status: 503 }) : undefined },
      [],
      "HTTP 503",
    ],
    [
      { override: (c) => c.path === "/team" ? new Response("<html>") : undefined },
      [],
      "not a JSON object",
    ],
    [{ override: (c) => c.path === "/team" ? Response.json({}) : undefined }, [], 'no "teams"'],
    [{ spaces: [{ id: "S1", name: "X" } as never] }, [], "lists no statuses"],
    [
      { override: (_c, i) => i === 0 ? Response.json({ name: "f" }) : undefined },
      ["--apply"],
      "carries no id",
    ],
  ];
  for (const [opts, args, expected] of cases) {
    const { home } = await makeHome();
    const h = harness(home, fakeClickUp(opts).fetch);
    assertEquals(await run(args, h.deps), EXIT_REFUSED, expected);
    assertStringIncludes(h.err.join("\n"), expected);
  }
});

Deno.test("files: a missing board, a malformed state record, or no HOME refuses", async () => {
  const missing = await makeHome(null);
  const h1 = harness(missing.home, fakeClickUp().fetch);
  assertEquals(await run([], h1.deps), EXIT_REFUSED);
  assertStringIncludes(h1.err.join("\n"), "is missing");

  for (const bad of ["{ nope", JSON.stringify({ version: 2 })]) {
    const { home, dir } = await makeHome();
    await Deno.writeTextFile(`${dir}/${STATE_FILE}`, bad);
    const api = fakeClickUp();
    const h = harness(home, api.fetch);
    assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
    assertStringIncludes(h.err.join("\n"), "state record");
    assertEquals(api.calls.length, 0);
  }

  const h3 = harness("", fakeClickUp().fetch);
  assertEquals(await run([], h3.deps), EXIT_REFUSED);
  assertStringIncludes(h3.err.join("\n"), "HOME is not set");
});

// ---------- task registration ----------

Deno.test("deno.json registers clc:clickup-setup with exactly the scoped permissions", async () => {
  const config = JSON.parse(await Deno.readTextFile(`${REPO_ROOT}deno.json`));
  const dir = "$HOME/Dropbox/web-jam-llms/CollegeLutheran";
  assertEquals(
    config.tasks["clc:clickup-setup"],
    "deno run --allow-net=api.clickup.com --allow-env=HOME,CLICKUP_API_TOKEN " +
      `--allow-read=${dir} --allow-write=${dir} src/clc/clickup_setup.ts`,
  );
});

Deno.test("deno task clc:clickup-setup runs under its scoped permissions", async () => {
  const help = await new Deno.Command("deno", {
    args: ["task", "-q", "clc:clickup-setup", "--help"],
    cwd: REPO_ROOT,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(help.code, EXIT_OK);
  assertStringIncludes(new TextDecoder().decode(help.stdout), "Usage:");

  // With a temp HOME holding a board and no token, the real entry point reads the board under
  // --allow-read and refuses on the missing token: no permission prompt, no network.
  const { home } = await makeHome(sampleBoard(), null);
  const denoDir = Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`;
  // An empty CLICKUP_API_TOKEN counts as unset, so a token in the caller's environment is ignored.
  const env: Record<string, string> = { HOME: home, DENO_DIR: denoDir, CLICKUP_API_TOKEN: "" };
  // --apply also locks the board's folder first, which the same permissions must allow.
  for (const args of [[], ["--apply"]]) {
    const refused = await new Deno.Command("deno", {
      args: ["task", "-q", "clc:clickup-setup", ...args],
      cwd: REPO_ROOT,
      env,
      clearEnv: false,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(refused.stderr);
    assertEquals(refused.code, EXIT_REFUSED, stderr);
    assertStringIncludes(stderr, "no ClickUp token");
  }
});
