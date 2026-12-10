// ClickUp board setup CLI (web-jam-tools#2100). Populates and updates the Vision and Action
// Team's private ClickUp board through ClickUp REST API v2 from a private Dropbox JSON file.
//
// Design: ~/Dropbox/web-jam-llms/CollegeLutheran/clc-vision-and-action-design.md,
// "Automated board setup via ClickUp REST API v2" and "Where Things Live". No church data lives
// in this repository: the board definition, the state record and the token are all in Dropbox.
//
// Outcomes (fail closed):
//   exit 0 — valid input; dry-run previewed, or --apply created what was missing.
//   exit 1 — invalid or mismatched input (bad schema, slugs, statuses, flags); nothing written.
//   exit 2 — refused: an unreadable file, a missing token, or a non-2xx, unparseable or
//            unreachable ClickUp response. Anything already created is in the state record, so
//            re-running --apply continues where it stopped.
//
// Run:
//   deno task clc:clickup-setup            # dry-run (default): reads only, zero writes
//   deno task clc:clickup-setup --apply    # creates whatever the state record lacks

export const DATA_DIR_SUFFIX = "/Dropbox/web-jam-llms/CollegeLutheran";
export const BOARD_FILE = "vision-and-action-clickup-board.json";
export const STATE_FILE = "clickup-board-state.json";
export const TOKEN_FILE = "clickup-api.token";
export const TOKEN_ENV = "CLICKUP_API_TOKEN";
export const API_BASE = "https://api.clickup.com/api/v2";
export const CHECKLIST_NAME = "Checklist";
export const BOARD_VIEW_NAME = "Board";
// ClickUp Free Forever allows 100 requests per minute; pacing keeps a full first run under it.
export const DEFAULT_MIN_INTERVAL_MS = 650;

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_REFUSED = 2;

export const USAGE = `Usage: deno task clc:clickup-setup [--dry-run | --apply]

Creates the Vision and Action Team ClickUp board from private Dropbox JSON.

Options:
  --dry-run   Preview what would be created (the default). Reads only; zero writes.
  --apply     Create every Folder, List, Task, Checklist, Checklist item, Dependency and
              Folder Board view that the state record does not already hold.
  -h, --help  Show this help.

Files (all in ~${DATA_DIR_SUFFIX}/):
  ${BOARD_FILE}   board definition (read)
  ${STATE_FILE}             slug-to-ClickUp-ID record (written by --apply)
  ${TOKEN_FILE}                    Personal API Token, chmod 600 (read when
                                       ${TOKEN_ENV} is unset)

Board JSON schema (unknown keys are refused):
  {
    "workspace": "optional; required when the token sees more than one Workspace",
    "space": "optional; required when the Workspace has more than one Space",
    "folder": "Folder name",
    "epics": [
      { "slug": "kebab-case", "name": "List name, e.g. Epic: <Name>",
        "stories": [
          { "slug": "kebab-case", "title": "card title", "description": "text",
            "status": "a status configured on the Space",
            "checklist": ["optional unique checklist item", "..."] } ] } ],
    "dependencies": [ { "storySlug": "waits", "dependsOnSlug": "on this one" } ]
  }

Exit codes: 0 ok, 1 invalid input (nothing written), 2 refused (unreadable file, missing token,
or ClickUp API failure; re-run --apply to continue).`;

export class InvalidInputError extends Error {}
export class RefusalError extends Error {}

// ---------- board definition ----------

export interface Story {
  slug: string;
  title: string;
  description: string;
  status: string;
  checklist: string[];
}

export interface Epic {
  slug: string;
  name: string;
  stories: Story[];
}

export interface Dependency {
  storySlug: string;
  dependsOnSlug: string;
}

export interface Board {
  workspace?: string;
  space?: string;
  folder: string;
  epics: Epic[];
  dependencies: Dependency[];
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function checkKeys(
  obj: Record<string, unknown>,
  allowed: string[],
  where: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) errors.push(`${where}: unknown key "${key}"`);
  }
}

function checkSlug(v: unknown, where: string, seen: Set<string>, errors: string[]): string {
  if (typeof v !== "string" || !SLUG.test(v)) {
    errors.push(`${where}: must be a lowercase kebab-case slug`);
  } else if (seen.has(v)) {
    errors.push(`${where}: duplicate slug "${v}"`);
  } else {
    seen.add(v);
  }
  return String(v);
}

function parseStory(s: unknown, where: string, slugs: Set<string>, errors: string[]): Story {
  if (!isObject(s)) {
    errors.push(`${where}: must be an object`);
    return { slug: "", title: "", description: "", status: "", checklist: [] };
  }
  checkKeys(s, ["slug", "title", "description", "status", "checklist"], where, errors);
  const slug = checkSlug(s.slug, `${where}.slug`, slugs, errors);
  if (!isNonEmptyString(s.title)) errors.push(`${where}.title: must be a non-empty string`);
  if (typeof s.description !== "string") errors.push(`${where}.description: must be a string`);
  if (!isNonEmptyString(s.status)) errors.push(`${where}.status: must be a non-empty string`);
  const checklist: string[] = [];
  if (s.checklist !== undefined) {
    if (!Array.isArray(s.checklist)) {
      errors.push(`${where}.checklist: must be an array of strings`);
    } else {
      s.checklist.forEach((item, k) => {
        if (!isNonEmptyString(item)) {
          errors.push(`${where}.checklist[${k}]: must be a non-empty string`);
        } else if (checklist.includes(item)) {
          errors.push(`${where}.checklist[${k}]: duplicate item "${item}"`);
        } else {
          checklist.push(item);
        }
      });
    }
  }
  return {
    slug,
    title: String(s.title),
    description: String(s.description),
    status: String(s.status),
    checklist,
  };
}

/** Validates the board JSON. Collects every problem, then throws one InvalidInputError. */
export function parseBoard(raw: unknown): Board {
  if (!isObject(raw)) throw new InvalidInputError("board: top level must be a JSON object");
  const errors: string[] = [];
  checkKeys(raw, ["workspace", "space", "folder", "epics", "dependencies"], "board", errors);
  for (const key of ["workspace", "space"]) {
    if (raw[key] !== undefined && !isNonEmptyString(raw[key])) {
      errors.push(`board.${key}: must be a non-empty string when present`);
    }
  }
  if (!isNonEmptyString(raw.folder)) errors.push("board.folder: must be a non-empty string");

  const epics: Epic[] = [];
  const epicSlugs = new Set<string>();
  const listNames = new Set<string>();
  const storySlugs = new Set<string>();
  if (!Array.isArray(raw.epics) || raw.epics.length === 0) {
    errors.push("board.epics: must be a non-empty array");
  } else {
    raw.epics.forEach((e, i) => {
      const where = `board.epics[${i}]`;
      if (!isObject(e)) {
        errors.push(`${where}: must be an object`);
        return;
      }
      checkKeys(e, ["slug", "name", "stories"], where, errors);
      const slug = checkSlug(e.slug, `${where}.slug`, epicSlugs, errors);
      if (!isNonEmptyString(e.name)) {
        errors.push(`${where}.name: must be a non-empty string`);
      } else if (listNames.has(e.name)) {
        errors.push(`${where}.name: duplicate List name "${e.name}"`);
      } else {
        listNames.add(e.name);
      }
      const stories: Story[] = [];
      if (!Array.isArray(e.stories)) {
        errors.push(`${where}.stories: must be an array`);
      } else {
        e.stories.forEach((s, j) => {
          stories.push(parseStory(s, `${where}.stories[${j}]`, storySlugs, errors));
        });
      }
      epics.push({ slug, name: String(e.name), stories });
    });
  }

  const dependencies: Dependency[] = [];
  const edges = new Set<string>();
  if (!Array.isArray(raw.dependencies)) {
    errors.push("board.dependencies: must be an array (empty when there are none)");
  } else {
    raw.dependencies.forEach((d, i) => {
      const where = `board.dependencies[${i}]`;
      if (!isObject(d)) {
        errors.push(`${where}: must be an object`);
        return;
      }
      checkKeys(d, ["storySlug", "dependsOnSlug"], where, errors);
      const { storySlug, dependsOnSlug } = d;
      let ok = true;
      for (const [key, value] of [["storySlug", storySlug], ["dependsOnSlug", dependsOnSlug]]) {
        if (typeof value !== "string" || !storySlugs.has(value)) {
          errors.push(`${where}.${key}: "${String(value)}" names no story in the board`);
          ok = false;
        }
      }
      if (!ok) return;
      if (storySlug === dependsOnSlug) {
        errors.push(`${where}: story "${storySlug}" cannot depend on itself`);
        return;
      }
      const key = edgeKey(storySlug as string, dependsOnSlug as string);
      if (edges.has(key)) {
        errors.push(`${where}: duplicate dependency ${key}`);
        return;
      }
      edges.add(key);
      dependencies.push({ storySlug: storySlug as string, dependsOnSlug: dependsOnSlug as string });
    });
  }

  if (errors.length > 0) throw new InvalidInputError(errors.join("\n"));
  return {
    workspace: raw.workspace as string | undefined,
    space: raw.space as string | undefined,
    folder: raw.folder as string,
    epics,
    dependencies,
  };
}

export function edgeKey(storySlug: string, dependsOnSlug: string): string {
  return `${storySlug}->${dependsOnSlug}`;
}

// ---------- state record ----------

export interface BoardState {
  version: 1;
  workspaceId?: string;
  spaceId?: string;
  folderId?: string;
  boardViewId?: string;
  lists: Record<string, string>;
  tasks: Record<string, string>;
  checklists: Record<string, string>;
  checklistItems: Record<string, Record<string, string>>;
  dependencies: string[];
}

export function emptyState(): BoardState {
  return { version: 1, lists: {}, tasks: {}, checklists: {}, checklistItems: {}, dependencies: [] };
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return isObject(v) && Object.values(v).every((x) => typeof x === "string");
}

/** A malformed state record is refused: guessing at it could create the board twice. */
export function parseState(raw: unknown): BoardState {
  const ok = isObject(raw) &&
    raw.version === 1 &&
    ["workspaceId", "spaceId", "folderId", "boardViewId"].every((k) =>
      raw[k] === undefined || isNonEmptyString(raw[k])
    ) &&
    isStringRecord(raw.lists) &&
    isStringRecord(raw.tasks) &&
    isStringRecord(raw.checklists) &&
    isObject(raw.checklistItems) &&
    Object.values(raw.checklistItems).every(isStringRecord) &&
    Array.isArray(raw.dependencies) &&
    raw.dependencies.every((d) => typeof d === "string");
  if (!ok) {
    throw new RefusalError(
      "the state record is malformed; refusing rather than risk creating the board twice",
    );
  }
  return raw as unknown as BoardState;
}

async function saveState(path: string, state: BoardState): Promise<void> {
  const tmp = `${path}.tmp`;
  await Deno.writeTextFile(tmp, JSON.stringify(state, null, 2) + "\n");
  await Deno.rename(tmp, path);
}

// ---------- files and token ----------

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function readText(path: string, what: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw new RefusalError(`cannot read the ${what} at ${path}: ${errorMessage(e)}`);
  }
}

function checkToken(token: string, source: string): string {
  if (token === "") throw new RefusalError(`the ClickUp token in ${source} is empty`);
  if (/\s/.test(token)) throw new RefusalError(`the ClickUp token in ${source} contains spaces`);
  return token;
}

/** Reads the token from CLICKUP_API_TOKEN, else from the chmod-600 token file. Never prints it. */
export async function loadToken(
  env: (name: string) => string | undefined,
  dir: string,
): Promise<string> {
  const fromEnv = env(TOKEN_ENV)?.trim();
  if (fromEnv) return checkToken(fromEnv, TOKEN_ENV);
  const path = `${dir}/${TOKEN_FILE}`;
  let info: Deno.FileInfo;
  try {
    info = await Deno.stat(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      throw new RefusalError(
        `no ClickUp token: set ${TOKEN_ENV} or save the token in ${path} (chmod 600)`,
      );
    }
    throw new RefusalError(`cannot read the token file ${path}: ${errorMessage(e)}`);
  }
  if (info.mode !== null && (info.mode & 0o077) !== 0) {
    throw new RefusalError(
      `${path} is readable by other users (mode ${(info.mode & 0o777).toString(8)}); ` +
        `run chmod 600 on it`,
    );
  }
  const text = await readText(path, "token file");
  if (text === null) throw new RefusalError(`cannot read the token file ${path}`);
  return checkToken(text.trim(), path);
}

// ---------- ClickUp client ----------

export interface Deps {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  log: (line: string) => void;
  error: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  minIntervalMs: number;
}

type Json = Record<string, unknown>;

export class ClickUpClient {
  #last = Number.NEGATIVE_INFINITY;

  constructor(private readonly token: string, private readonly deps: Deps) {}

  redact(text: string): string {
    return text.replaceAll(this.token, "[REDACTED]");
  }

  async request(method: "GET" | "POST", path: string, body?: unknown): Promise<Json> {
    const wait = this.#last + this.deps.minIntervalMs - this.deps.now();
    if (wait > 0) await this.deps.sleep(wait);
    this.#last = this.deps.now();
    const where = `${method} ${path}`;
    let res: Response;
    try {
      res = await this.deps.fetch(`${API_BASE}${path}`, {
        method,
        headers: { Authorization: this.token, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new RefusalError(`${where}: could not reach ClickUp: ${this.redact(errorMessage(e))}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await res.text());
    } catch {
      parsed = undefined;
    }
    if (!res.ok) {
      let detail = "";
      if (isObject(parsed) && typeof parsed.err === "string") {
        const code = typeof parsed.ECODE === "string" ? ` ${parsed.ECODE}` : "";
        detail = ` (${this.redact(parsed.err)}${this.redact(code)})`;
      }
      throw new RefusalError(`${where}: ClickUp answered HTTP ${res.status}${detail}`);
    }
    if (!isObject(parsed)) {
      throw new RefusalError(`${where}: ClickUp sent a response that is not a JSON object`);
    }
    return parsed;
  }
}

function idOf(v: unknown, what: string): string {
  if (isNonEmptyString(v)) return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  throw new RefusalError(`ClickUp's response for ${what} carries no id`);
}

// ---------- target resolution ----------

interface Named {
  id: string;
  name: string;
}

export interface Target {
  workspace: Named;
  space: Named;
  /** lower-cased status -> the Space's own spelling */
  statuses: Map<string, string>;
}

function namedList(res: Json, key: string, what: string): (Named & { raw: Json })[] {
  const items = res[key];
  if (!Array.isArray(items)) throw new RefusalError(`ClickUp's ${what} response has no "${key}"`);
  return items.map((item) => {
    if (!isObject(item) || !isNonEmptyString(item.name)) {
      throw new RefusalError(`ClickUp's ${what} response holds an entry with no name`);
    }
    return { id: idOf(item.id, what), name: item.name, raw: item };
  });
}

function pick<T extends Named>(items: T[], wanted: string | undefined, kind: string): T {
  const names = items.map((i) => `"${i.name}"`).join(", ") || "none";
  if (wanted === undefined) {
    if (items.length === 1) return items[0];
    throw new InvalidInputError(
      `the board names no ${kind} and the token sees ${items.length} (${names}); ` +
        `add "${kind}" to the board JSON`,
    );
  }
  const matches = items.filter((i) => i.name === wanted);
  if (matches.length === 1) return matches[0];
  throw new InvalidInputError(
    matches.length === 0
      ? `no ${kind} named "${wanted}" (found: ${names})`
      : `${matches.length} ${kind}s are named "${wanted}"; rename one in ClickUp`,
  );
}

/** Read-only GETs: finds the Workspace and Space, then checks statuses and the state record. */
export async function resolveTarget(
  client: ClickUpClient,
  board: Board,
  state: BoardState,
): Promise<Target> {
  const teams = namedList(await client.request("GET", "/team"), "teams", "Workspace");
  const workspace = pick(teams, board.workspace, "workspace");
  const spaces = namedList(
    await client.request("GET", `/team/${workspace.id}/space?archived=false`),
    "spaces",
    "Space",
  );
  const space = pick(spaces, board.space, "space");

  if (state.workspaceId !== undefined && state.workspaceId !== workspace.id) {
    throw new InvalidInputError(
      `the state record belongs to Workspace ${state.workspaceId}, not "${workspace.name}"`,
    );
  }
  if (state.spaceId !== undefined && state.spaceId !== space.id) {
    throw new InvalidInputError(
      `the state record belongs to Space ${state.spaceId}, not "${space.name}"`,
    );
  }

  if (!Array.isArray(space.raw.statuses)) {
    throw new RefusalError(`ClickUp's Space response for "${space.name}" lists no statuses`);
  }
  const statuses = new Map<string, string>();
  for (const s of space.raw.statuses) {
    if (isObject(s) && isNonEmptyString(s.status)) statuses.set(s.status.toLowerCase(), s.status);
  }
  const missing = new Set<string>();
  for (const epic of board.epics) {
    for (const story of epic.stories) {
      if (!statuses.has(story.status.toLowerCase())) missing.add(story.status);
    }
  }
  if (missing.size > 0) {
    throw new InvalidInputError(
      `status ${[...missing].map((s) => `"${s}"`).join(", ")} is not set on Space ` +
        `"${space.name}" (it has: ${[...statuses.values()].join(", ")}); ` +
        `add it in ClickUp or fix the board JSON`,
    );
  }
  return { workspace, space, statuses };
}

// ---------- plan and apply ----------

export interface Step {
  describe: string;
  apply: () => Promise<void>;
}

// Create Folder View requires every one of these body fields (ClickUp API v2 reference).
export const BOARD_VIEW_BODY = {
  name: BOARD_VIEW_NAME,
  type: "board",
  grouping: { field: "status", dir: 1, collapsed: [], ignore: false },
  divide: { field: null, dir: null, collapsed: false },
  sorting: { fields: [] },
  filters: { op: "AND", fields: [], search: "", show_closed: false },
  columns: { fields: [] },
  team_sidebar: { assignees: [], assigned_comments: false, unassigned_tasks: false },
  settings: {
    show_task_locations: false,
    show_subtasks: 3,
    show_subtask_parent_names: false,
    show_closed_subtasks: false,
    show_assignees: true,
    show_images: true,
    collapse_empty_columns: null,
    me_comments: true,
    me_subtasks: true,
    me_checklists: true,
  },
};

function need(id: string | undefined, what: string): string {
  if (id === undefined) throw new RefusalError(`internal: ${what} has no ClickUp id yet`);
  return id;
}

/** Lists, in order, every entity the state record does not yet hold. */
export function planSteps(
  board: Board,
  state: BoardState,
  target: Target,
  client: ClickUpClient,
): Step[] {
  const steps: Step[] = [];
  const titles = new Map<string, string>();
  for (const epic of board.epics) for (const s of epic.stories) titles.set(s.slug, s.title);

  if (state.folderId === undefined) {
    steps.push({
      describe: `Folder "${board.folder}"`,
      apply: async () => {
        const res = await client.request("POST", `/space/${target.space.id}/folder`, {
          name: board.folder,
        });
        state.folderId = idOf(res.id, "Create Folder");
      },
    });
  }

  for (const epic of board.epics) {
    if (state.lists[epic.slug] === undefined) {
      steps.push({
        describe: `List "${epic.name}"`,
        apply: async () => {
          const folderId = need(state.folderId, "the Folder");
          const res = await client.request("POST", `/folder/${folderId}/list`, {
            name: epic.name,
          });
          state.lists[epic.slug] = idOf(res.id, "Create List");
        },
      });
    }
    for (const story of epic.stories) {
      if (state.tasks[story.slug] === undefined) {
        steps.push({
          describe: `Task "${story.title}" in List "${epic.name}"`,
          apply: async () => {
            const listId = need(state.lists[epic.slug], `List "${epic.name}"`);
            const res = await client.request("POST", `/list/${listId}/task`, {
              name: story.title,
              description: story.description,
              status: target.statuses.get(story.status.toLowerCase()),
            });
            state.tasks[story.slug] = idOf(res.id, "Create Task");
          },
        });
      }
      if (story.checklist.length === 0) continue;
      if (state.checklists[story.slug] === undefined) {
        steps.push({
          describe: `Checklist on Task "${story.title}"`,
          apply: async () => {
            const taskId = need(state.tasks[story.slug], `Task "${story.title}"`);
            const res = await client.request("POST", `/task/${taskId}/checklist`, {
              name: CHECKLIST_NAME,
            });
            state.checklists[story.slug] = idOf(
              isObject(res.checklist) ? res.checklist.id : undefined,
              "Create Checklist",
            );
          },
        });
      }
      for (const item of story.checklist) {
        if (state.checklistItems[story.slug]?.[item] !== undefined) continue;
        steps.push({
          describe: `Checklist item "${item}" on Task "${story.title}"`,
          apply: async () => {
            const checklistId = need(state.checklists[story.slug], `Checklist on "${story.title}"`);
            const res = await client.request("POST", `/checklist/${checklistId}/checklist_item`, {
              name: item,
            });
            const items = isObject(res.checklist) && Array.isArray(res.checklist.items)
              ? res.checklist.items
              : [];
            const created = items.filter((i) => isObject(i) && i.name === item).at(-1);
            const id = idOf(isObject(created) ? created.id : undefined, "Create Checklist Item");
            (state.checklistItems[story.slug] ??= {})[item] = id;
          },
        });
      }
    }
  }

  for (const dep of board.dependencies) {
    const key = edgeKey(dep.storySlug, dep.dependsOnSlug);
    if (state.dependencies.includes(key)) continue;
    const story = titles.get(dep.storySlug);
    const prerequisite = titles.get(dep.dependsOnSlug);
    steps.push({
      describe: `Dependency "${story}" waits on "${prerequisite}"`,
      apply: async () => {
        const taskId = need(state.tasks[dep.storySlug], `Task "${story}"`);
        const dependsOn = need(state.tasks[dep.dependsOnSlug], `Task "${prerequisite}"`);
        await client.request("POST", `/task/${taskId}/dependency`, { depends_on: dependsOn });
        state.dependencies.push(key);
      },
    });
  }

  if (state.boardViewId === undefined) {
    steps.push({
      describe: `Folder Board view "${BOARD_VIEW_NAME}"`,
      apply: async () => {
        const folderId = need(state.folderId, "the Folder");
        const res = await client.request("POST", `/folder/${folderId}/view`, BOARD_VIEW_BODY);
        state.boardViewId = idOf(isObject(res.view) ? res.view.id : undefined, "Create View");
      },
    });
  }
  return steps;
}

// ---------- CLI ----------

export function parseArgs(args: string[]): { apply: boolean; help: boolean } {
  let apply = false;
  let dryRun = false;
  let help = false;
  for (const arg of args) {
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else throw new InvalidInputError(`unknown argument "${arg}"\n\n${USAGE}`);
  }
  if (apply && dryRun) throw new InvalidInputError("--apply and --dry-run cannot be combined");
  return { apply, help };
}

export async function run(args: string[], deps: Deps): Promise<number> {
  let token: string | undefined;
  let applying = false;
  try {
    const opts = parseArgs(args);
    if (opts.help) {
      deps.log(USAGE);
      return EXIT_OK;
    }
    const home = deps.env("HOME");
    if (!home) throw new RefusalError("HOME is not set");
    const dir = `${home}${DATA_DIR_SUFFIX}`;
    const boardPath = `${dir}/${BOARD_FILE}`;
    const statePath = `${dir}/${STATE_FILE}`;

    const boardText = await readText(boardPath, "board definition");
    if (boardText === null) throw new RefusalError(`the board definition ${boardPath} is missing`);
    let boardJson: unknown;
    try {
      boardJson = JSON.parse(boardText);
    } catch (e) {
      throw new InvalidInputError(`${boardPath} is not valid JSON: ${errorMessage(e)}`);
    }
    const board = parseBoard(boardJson);

    const stateText = await readText(statePath, "state record");
    let state = emptyState();
    if (stateText !== null) {
      try {
        state = parseState(JSON.parse(stateText));
      } catch (e) {
        if (e instanceof RefusalError) throw e;
        throw new RefusalError(`the state record ${statePath} is not valid JSON`);
      }
    }

    token = await loadToken(deps.env, dir);
    const client = new ClickUpClient(token, deps);
    const target = await resolveTarget(client, board, state);
    const steps = planSteps(board, state, target, client);
    const where = `Workspace "${target.workspace.name}", Space "${target.space.name}"`;

    if (!opts.apply) {
      if (steps.length === 0) {
        deps.log(`[dry-run] ${where}: the board is up to date; nothing to create.`);
      } else {
        deps.log(`[dry-run] ${where}: ${steps.length} to create (nothing written):`);
        for (const step of steps) deps.log(`  - ${step.describe}`);
        deps.log("Re-run with --apply to create them.");
      }
      return EXIT_OK;
    }

    if (steps.length === 0) {
      deps.log(`[apply] ${where}: the board is up to date; nothing to create.`);
      return EXIT_OK;
    }
    applying = true;
    state.workspaceId = target.workspace.id;
    state.spaceId = target.space.id;
    for (const [i, step] of steps.entries()) {
      await step.apply();
      await saveState(statePath, state);
      deps.log(`[apply] (${i + 1}/${steps.length}) created ${step.describe}`);
    }
    deps.log(`[apply] ${where}: created ${steps.length}; state saved to ${statePath}`);
    return EXIT_OK;
  } catch (e) {
    let message = errorMessage(e);
    if (token) message = message.replaceAll(token, "[REDACTED]");
    if (e instanceof InvalidInputError) {
      deps.error(`clc:clickup-setup: invalid input; nothing written.\n${message}`);
      return EXIT_INVALID;
    }
    const resume = applying
      ? "\nEverything created so far is in the state record; re-run --apply to continue."
      : "";
    deps.error(`clc:clickup-setup: refused: ${message}${resume}`);
    return EXIT_REFUSED;
  }
}

if (import.meta.main) {
  const code = await run(Deno.args, {
    env: (name) => Deno.env.get(name),
    fetch: globalThis.fetch.bind(globalThis),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    minIntervalMs: DEFAULT_MIN_INTERVAL_MS,
  });
  Deno.exit(code);
}
