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

interface FakeOptions {
  teams?: { id: string; name: string }[];
  spaces?: { id: string; name: string; statuses: { status: string }[] }[];
  /** Return a Response to override the fake's normal answer for one call. */
  override?: (call: Call, postIndex: number) => Response | undefined;
}

const SPACE_STATUSES = [
  { status: "backlog" },
  { status: "ready for sprint" },
  { status: "in progress" },
  { status: "waiting / council review" },
  { status: "done" },
];

/** A minimal in-memory ClickUp that hands out sequential ids. */
function fakeClickUp(opts: FakeOptions = {}) {
  const calls: Call[] = [];
  const checklistItems = new Map<string, { id: string; name: string }[]>();
  let nextId = 1;
  let posts = 0;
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
    if (overridden) return Promise.resolve(overridden);
    const json = (v: unknown) => Promise.resolve(Response.json(v));
    const id = () => `id${nextId++}`;
    if (call.method === "GET" && path === "/team") {
      return json({ teams: opts.teams ?? [{ id: "W1", name: "Church" }] });
    }
    if (call.method === "GET" && /^\/team\/[^/]+\/space\?archived=false$/.test(path)) {
      return json({
        spaces: opts.spaces ?? [{ id: "S1", name: "Committee", statuses: SPACE_STATUSES }],
      });
    }
    if (call.method === "POST") {
      if (/^\/task\/[^/]+\/checklist$/.test(path)) {
        const cid = id();
        checklistItems.set(cid, []);
        return json({ checklist: { id: cid, name: call.body?.name, items: [] } });
      }
      const item = path.match(/^\/checklist\/([^/]+)\/checklist_item$/);
      if (item) {
        const items = checklistItems.get(item[1]) ?? [];
        items.push({ id: id(), name: String(call.body?.name) });
        return json({ checklist: { id: item[1], items } });
      }
      if (/^\/task\/[^/]+\/dependency$/.test(path)) return json({});
      if (/^\/folder\/[^/]+\/view$/.test(path)) return json({ view: { id: id(), type: "board" } });
      if (/^\/(space|folder|list)\/[^/]+\/(folder|list|task)$/.test(path)) {
        return json({ id: id() });
      }
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  return {
    fetch: fetchFn as typeof fetch,
    calls,
    posts: () => calls.filter((c) => c.method === "POST"),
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

Deno.test("appended stories and checklist items are the only things created later", async () => {
  const { home, dir } = await makeHome();
  assertEquals(await run(["--apply"], harness(home, fakeClickUp().fetch).deps), EXIT_OK);
  const board = sampleBoard();
  const epics = board.epics as { stories: unknown[] }[];
  (epics[0].stories[0] as { checklist: string[] }).checklist.push("four");
  epics[1].stories.push(story("d"));
  (board.dependencies as unknown[]).push({ storySlug: "d", dependsOnSlug: "c" });
  await Deno.writeTextFile(`${dir}/${BOARD_FILE}`, JSON.stringify(board));
  const api = fakeClickUp();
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

Deno.test("an interrupted --apply saves progress, refuses, and a re-run finishes without duplicates", async () => {
  const { home, dir } = await makeHome();
  const failing = fakeClickUp({
    override: (_c, i) => i === 5 ? new Response("boom", { status: 500 }) : undefined,
  });
  const h = harness(home, failing.fetch);
  assertEquals(await run(["--apply"], h.deps), EXIT_REFUSED);
  assertStringIncludes(h.err.join("\n"), "HTTP 500");
  assertStringIncludes(h.err.join("\n"), "re-run --apply to continue");
  const partial = await readState(dir);
  assertEquals(Object.keys(partial.tasks as object), ["a"]);

  const resume = fakeClickUp();
  assertEquals(await run(["--apply"], harness(home, resume.fetch).deps), EXIT_OK);
  // 5 creates succeeded before the failure; the re-run makes exactly the rest.
  assertEquals(resume.posts().length, FULL_CREATES - 5);
});

Deno.test("requests are paced to stay under ClickUp's 100-per-minute limit", async () => {
  const { home } = await makeHome();
  const h = harness(home, fakeClickUp().fetch);
  h.deps.minIntervalMs = 650;
  assertEquals(await run(["--apply"], h.deps), EXIT_OK);
  assertEquals(h.sleeps.length, FULL_CREATES + 1);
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
  for (const args of [["--apply=yes"], ["--force"], ["--apply", "--dry-run"], ["apply"]]) {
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
  const refused = await new Deno.Command("deno", {
    args: ["task", "-q", "clc:clickup-setup"],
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
});
