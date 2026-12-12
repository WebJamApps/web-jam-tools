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
//            unreachable ClickUp response, or a pending create it cannot identify. Each create
//            is saved in the state record as pending before it is sent, with the ids of
//            same-name records already there. Re-running --apply records the one new matching
//            record; when there is none or several, it keeps the create pending and asks the
//            operator to check ClickUp and settle it with --resolve-pending. An --apply is
//            also refused while another one is running for the same board.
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
  --resolve-pending=<id|none>
              With --apply, settle a create an interrupted run left pending once you have
              checked ClickUp: the id of the record this tool created, or "none" when it
              was not created.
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
another --apply running, or ClickUp API failure; re-run --apply to continue).`;

export class InvalidInputError extends Error {}
export class RefusalError extends Error {}
/** ClickUp answered with a non-2xx status. */
export class HttpError extends RefusalError {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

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
  if (!isNonEmptyString(s.description)) {
    errors.push(`${where}.description: must be a non-empty string`);
  }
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

export const PENDING_KINDS = [
  "folder",
  "list",
  "task",
  "checklist",
  "checklistItem",
  "dependency",
  "view",
] as const;
export type PendingKind = typeof PENDING_KINDS[number];

/** Fields each kind of pending create must carry besides kind, describe, parentId and name. */
const PENDING_FIELDS: Record<PendingKind, ("slug" | "item" | "edge" | "taskId")[]> = {
  folder: [],
  list: ["slug"],
  task: ["slug"],
  checklist: ["slug"],
  checklistItem: ["slug", "item", "taskId"],
  dependency: ["edge"],
  view: [],
};

/**
 * A create sent to ClickUp whose result is not yet in the state record. It is saved before the
 * request goes out, so a lost response or a failed state write leaves it behind for the next run
 * to check against ClickUp instead of sending the create a second time.
 */
export interface Pending extends PendingDraft {
  /** Ids of matching records ClickUp already held before the create was sent. */
  existing: string[];
}

export interface PendingDraft {
  kind: PendingKind;
  describe: string;
  /** The id in the create request's path: the Space, Folder, List, Task or Checklist. */
  parentId: string;
  /** The name sent; for a dependency, the prerequisite Task's id. */
  name: string;
  slug?: string;
  item?: string;
  edge?: string;
  /** For a Checklist item: the Task that holds the Checklist. */
  taskId?: string;
}

// Maps hold only the keys stored in them, so a slug or checklist item such as "constructor" never
// resolves to an inherited object property.
export interface BoardState {
  version: 1;
  workspaceId?: string;
  spaceId?: string;
  folderId?: string;
  boardViewId?: string;
  lists: Map<string, string>;
  tasks: Map<string, string>;
  checklists: Map<string, string>;
  checklistItems: Map<string, Map<string, string>>;
  dependencies: string[];
  pending?: Pending;
}

export function emptyState(): BoardState {
  return {
    version: 1,
    lists: new Map(),
    tasks: new Map(),
    checklists: new Map(),
    checklistItems: new Map(),
    dependencies: [],
  };
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return isObject(v) && Object.values(v).every((x) => typeof x === "string");
}

const OPTIONAL_PENDING_FIELDS = ["slug", "item", "edge", "taskId"];

function isPending(v: unknown): v is Pending {
  if (!isObject(v) || !(PENDING_KINDS as readonly unknown[]).includes(v.kind)) return false;
  const required = ["describe", "parentId", "name", ...PENDING_FIELDS[v.kind as PendingKind]];
  return Object.keys(v).every((k) =>
    k === "kind" || k === "existing" || required.includes(k) || OPTIONAL_PENDING_FIELDS.includes(k)
  ) &&
    Array.isArray(v.existing) && v.existing.every(isNonEmptyString) &&
    required.every((k) => isNonEmptyString(v[k])) &&
    OPTIONAL_PENDING_FIELDS.every((k) => v[k] === undefined || isNonEmptyString(v[k]));
}

function toMap(record: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(record));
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
    raw.dependencies.every((d) => typeof d === "string") &&
    (raw.pending === undefined || isPending(raw.pending));
  if (!ok) {
    throw new RefusalError(
      "the state record is malformed; refusing rather than risk creating the board twice",
    );
  }
  const state: BoardState = {
    version: 1,
    lists: toMap(raw.lists as Record<string, string>),
    tasks: toMap(raw.tasks as Record<string, string>),
    checklists: toMap(raw.checklists as Record<string, string>),
    checklistItems: new Map(
      Object.entries(raw.checklistItems as Record<string, Record<string, string>>).map((
        [slug, items],
      ) => [slug, toMap(items)]),
    ),
    dependencies: [...raw.dependencies as string[]],
  };
  for (const k of ["workspaceId", "spaceId", "folderId", "boardViewId"] as const) {
    if (raw[k] !== undefined) state[k] = raw[k] as string;
  }
  if (raw.pending !== undefined) state.pending = raw.pending as Pending;
  return state;
}

export function serializeState(state: BoardState): string {
  return JSON.stringify(
    {
      version: state.version,
      workspaceId: state.workspaceId,
      spaceId: state.spaceId,
      folderId: state.folderId,
      boardViewId: state.boardViewId,
      lists: Object.fromEntries(state.lists),
      tasks: Object.fromEntries(state.tasks),
      checklists: Object.fromEntries(state.checklists),
      checklistItems: Object.fromEntries(
        [...state.checklistItems].map(([slug, items]) => [slug, Object.fromEntries(items)]),
      ),
      dependencies: state.dependencies,
      pending: state.pending,
    },
    null,
    2,
  ) + "\n";
}

async function saveState(path: string, state: BoardState): Promise<void> {
  const tmp = `${path}.tmp`;
  try {
    await Deno.writeTextFile(tmp, serializeState(state));
    await Deno.rename(tmp, path);
  } catch (e) {
    throw new RefusalError(`cannot write the state record ${path}: ${errorMessage(e)}`);
  }
}

// ---------- files and token ----------

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Lets one --apply at a time run for a board: two that both read the state record before either
 * saved to it would each create the whole board. The lock is on the board's folder itself, since
 * the state record is replaced on every save and a lock file would be left behind in Dropbox. The
 * system drops it when the returned file is closed or the process ends, however it ends.
 */
async function lockBoard(dir: string): Promise<Deno.FsFile> {
  try {
    const folder = await Deno.open(dir, { read: true });
    if (await folder.tryLock(true)) return folder;
    folder.close();
  } catch (e) {
    throw new RefusalError(`cannot lock the board's folder ${dir}: ${errorMessage(e)}`);
  }
  throw new RefusalError(
    "another --apply is running for this board; wait for it to finish, then re-run",
  );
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
      throw new HttpError(res.status, `${where}: ClickUp answered HTTP ${res.status}${detail}`);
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
  /** Called at apply time, once earlier steps have recorded the ids this one needs. */
  prepare: () => { pending: PendingDraft; path: string; body: unknown };
}

// Create Folder View requires every one of these body fields (ClickUp API v2 reference).
export const BOARD_VIEW_BODY = {
  name: BOARD_VIEW_NAME,
  type: "board",
  grouping: { field: "status", dir: 1, collapsed: [], ignore: false },
  divide: { field: null, dir: null, collapsed: [] },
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
export function planSteps(board: Board, state: BoardState, target: Target): Step[] {
  const steps: Step[] = [];
  const titles = new Map<string, string>();
  for (const epic of board.epics) for (const s of epic.stories) titles.set(s.slug, s.title);

  if (state.folderId === undefined) {
    const describe = `Folder "${board.folder}"`;
    steps.push({
      describe,
      prepare: () => ({
        pending: { kind: "folder", describe, parentId: target.space.id, name: board.folder },
        path: `/space/${target.space.id}/folder`,
        body: { name: board.folder },
      }),
    });
  }

  for (const epic of board.epics) {
    if (!state.lists.has(epic.slug)) {
      const describe = `List "${epic.name}"`;
      steps.push({
        describe,
        prepare: () => {
          const folderId = need(state.folderId, "the Folder");
          return {
            pending: {
              kind: "list",
              describe,
              parentId: folderId,
              name: epic.name,
              slug: epic.slug,
            },
            path: `/folder/${folderId}/list`,
            body: { name: epic.name },
          };
        },
      });
    }
    for (const story of epic.stories) {
      if (!state.tasks.has(story.slug)) {
        const describe = `Task "${story.title}" in List "${epic.name}"`;
        steps.push({
          describe,
          prepare: () => {
            const listId = need(state.lists.get(epic.slug), `List "${epic.name}"`);
            return {
              pending: {
                kind: "task",
                describe,
                parentId: listId,
                name: story.title,
                slug: story.slug,
              },
              path: `/list/${listId}/task`,
              body: {
                name: story.title,
                description: story.description,
                status: target.statuses.get(story.status.toLowerCase()),
              },
            };
          },
        });
      }
      if (story.checklist.length === 0) continue;
      if (!state.checklists.has(story.slug)) {
        const describe = `Checklist on Task "${story.title}"`;
        steps.push({
          describe,
          prepare: () => {
            const taskId = need(state.tasks.get(story.slug), `Task "${story.title}"`);
            return {
              pending: {
                kind: "checklist",
                describe,
                parentId: taskId,
                name: CHECKLIST_NAME,
                slug: story.slug,
              },
              path: `/task/${taskId}/checklist`,
              body: { name: CHECKLIST_NAME },
            };
          },
        });
      }
      for (const item of story.checklist) {
        if (state.checklistItems.get(story.slug)?.has(item)) continue;
        const describe = `Checklist item "${item}" on Task "${story.title}"`;
        steps.push({
          describe,
          prepare: () => {
            const taskId = need(state.tasks.get(story.slug), `Task "${story.title}"`);
            const checklistId = need(
              state.checklists.get(story.slug),
              `Checklist on "${story.title}"`,
            );
            return {
              pending: {
                kind: "checklistItem",
                describe,
                parentId: checklistId,
                name: item,
                slug: story.slug,
                item,
                taskId,
              },
              path: `/checklist/${checklistId}/checklist_item`,
              body: { name: item },
            };
          },
        });
      }
    }
  }

  for (const dep of board.dependencies) {
    const edge = edgeKey(dep.storySlug, dep.dependsOnSlug);
    if (state.dependencies.includes(edge)) continue;
    const story = titles.get(dep.storySlug);
    const prerequisite = titles.get(dep.dependsOnSlug);
    const describe = `Dependency "${story}" waits on "${prerequisite}"`;
    steps.push({
      describe,
      prepare: () => {
        const taskId = need(state.tasks.get(dep.storySlug), `Task "${story}"`);
        const dependsOn = need(state.tasks.get(dep.dependsOnSlug), `Task "${prerequisite}"`);
        return {
          pending: { kind: "dependency", describe, parentId: taskId, name: dependsOn, edge },
          path: `/task/${taskId}/dependency`,
          body: { depends_on: dependsOn },
        };
      },
    });
  }

  if (state.boardViewId === undefined) {
    const describe = `Folder Board view "${BOARD_VIEW_NAME}"`;
    steps.push({
      describe,
      prepare: () => {
        const folderId = need(state.folderId, "the Folder");
        return {
          pending: { kind: "view", describe, parentId: folderId, name: BOARD_VIEW_NAME },
          path: `/folder/${folderId}/view`,
          body: BOARD_VIEW_BODY,
        };
      },
    });
  }
  return steps;
}

/**
 * The id ClickUp's response to a create gives the new record (a dependency has none). Create
 * Checklist Item answers with the whole Checklist, so the new item is the only one of its name
 * that was not there before; an answer that does not show exactly one is refused.
 */
export function createdId(pending: Pending, res: Json): string {
  const what = `Create ${pending.describe}`;
  switch (pending.kind) {
    case "checklist":
      return idOf(isObject(res.checklist) ? res.checklist.id : undefined, what);
    case "checklistItem": {
      const items = isObject(res.checklist) && Array.isArray(res.checklist.items)
        ? res.checklist.items
        : [];
      const created = items.filter((i) => isObject(i) && i.name === pending.item)
        .map((i) => idOf(i.id, what))
        .filter((id) => !pending.existing.includes(id));
      if (created.length !== 1) {
        throw new RefusalError(
          `ClickUp's response for ${what} does not single out the new item ` +
            `(it shows ${created.length} new items of that name)`,
        );
      }
      return created[0];
    }
    case "dependency":
      return need(pending.edge, "the dependency");
    case "view":
      return idOf(isObject(res.view) ? res.view.id : undefined, what);
    default:
      return idOf(res.id, what);
  }
}

/** Stores a created record's id where the plan looks for it. */
export function recordId(state: BoardState, pending: PendingDraft, id: string): void {
  const slug = () => need(pending.slug, `the slug of ${pending.describe}`);
  switch (pending.kind) {
    case "folder":
      state.folderId = id;
      break;
    case "list":
      state.lists.set(slug(), id);
      break;
    case "task":
      state.tasks.set(slug(), id);
      break;
    case "checklist":
      state.checklists.set(slug(), id);
      break;
    case "checklistItem": {
      const items = state.checklistItems.get(slug()) ?? new Map<string, string>();
      items.set(need(pending.item, `the item of ${pending.describe}`), id);
      state.checklistItems.set(slug(), items);
      break;
    }
    case "dependency":
      state.dependencies.push(need(pending.edge, `the edge of ${pending.describe}`));
      break;
    case "view":
      state.boardViewId = id;
      break;
  }
}

function knownIds(state: BoardState): Set<string> {
  const ids = new Set<string>([
    ...state.lists.values(),
    ...state.tasks.values(),
    ...state.checklists.values(),
  ]);
  for (const items of state.checklistItems.values()) for (const id of items.values()) ids.add(id);
  for (const id of [state.folderId, state.boardViewId]) if (id !== undefined) ids.add(id);
  return ids;
}

function idsNamed(
  res: Json,
  key: string,
  name: string,
  what: string,
  match: (item: Json) => boolean = () => true,
): string[] {
  const items = res[key];
  if (!Array.isArray(items)) throw new RefusalError(`ClickUp's ${what} response has no "${key}"`);
  return items.filter((i) => isObject(i) && i.name === name && match(i)).map((i) =>
    idOf(i.id, what)
  );
}

/**
 * Read-only GETs: the ids of every ClickUp record of the create's kind, name and parent (a Board
 * view must also be of type board). For a dependency, its edge when the dependency exists.
 */
export async function findMatches(client: ClickUpClient, p: PendingDraft): Promise<string[]> {
  switch (p.kind) {
    case "folder":
      return idsNamed(
        await client.request("GET", `/space/${p.parentId}/folder?archived=false`),
        "folders",
        p.name,
        "Get Folders",
      );
    case "list":
      return idsNamed(
        await client.request("GET", `/folder/${p.parentId}/list?archived=false`),
        "lists",
        p.name,
        "Get Lists",
      );
    case "view":
      return idsNamed(
        await client.request("GET", `/folder/${p.parentId}/view`),
        "views",
        p.name,
        "Get Folder Views",
        (view) => view.type === "board",
      );
    case "task": {
      const ids: string[] = [];
      for (let page = 0;; page++) {
        const res = await client.request(
          "GET",
          `/list/${p.parentId}/task?archived=false&include_closed=true&page=${page}`,
        );
        ids.push(...idsNamed(res, "tasks", p.name, "Get Tasks"));
        if (!Array.isArray(res.tasks) || res.tasks.length === 0 || res.last_page !== false) break;
      }
      return ids;
    }
    case "checklist":
      return idsNamed(
        await client.request("GET", `/task/${p.parentId}`),
        "checklists",
        p.name,
        "Get Task",
      );
    case "checklistItem": {
      const res = await client.request("GET", `/task/${need(p.taskId, p.describe)}`);
      if (!Array.isArray(res.checklists)) {
        throw new RefusalError(`ClickUp's Get Task response has no "checklists"`);
      }
      const checklist = res.checklists.find((c) => isObject(c) && c.id === p.parentId);
      return isObject(checklist) ? idsNamed(checklist, "items", p.name, "Get Task") : [];
    }
    case "dependency": {
      const res = await client.request("GET", `/task/${p.parentId}`);
      if (!Array.isArray(res.dependencies)) {
        throw new RefusalError(`ClickUp's Get Task response has no "dependencies"`);
      }
      const found = res.dependencies.some((d) =>
        isObject(d) && d.task_id === p.parentId && d.depends_on === p.name
      );
      return found ? [need(p.edge, p.describe)] : [];
    }
  }
}

/** The --resolve-pending value that says the operator confirmed the create is not in ClickUp. */
export const RESOLVE_NONE = "none";

/**
 * Settles a create an earlier --apply saved as pending without saving its result. It records a
 * record only when it is positively identified: exactly one record of the create's kind, name and
 * parent that ClickUp did not hold before the create was sent and the state does not already
 * hold. Anything else keeps the marker and refuses, telling the operator to verify in ClickUp and
 * settle it with --resolve-pending. Returns a line saying what it did, or null when nothing was
 * pending.
 */
export async function reconcilePending(
  client: ClickUpClient,
  state: BoardState,
  resolution?: string,
): Promise<string | null> {
  const p = state.pending;
  if (p === undefined) return null;
  const matches = await findMatches(client, p);
  const known = knownIds(state);
  if (p.kind === "dependency" && matches.length > 0) {
    // A dependency is a link, not a record: if it is there, the board holds what was asked for.
    delete state.pending;
    recordId(state, p, matches[0]);
    return `found ${p.describe} from an interrupted run already in ClickUp, so it is not created again`;
  }
  const fresh = matches.filter((id) => !p.existing.includes(id) && !known.has(id));
  const settle = `--apply --resolve-pending=<id>`;

  if (resolution === RESOLVE_NONE) {
    if (fresh.length > 0) {
      throw new RefusalError(
        `--resolve-pending=${RESOLVE_NONE} says ${p.describe} was not created, but ClickUp now ` +
          `holds ${fresh.length} matching record(s) made since the create was sent ` +
          `(ids ${fresh.join(", ")}). Check them in ClickUp and pass the one this tool created ` +
          `with ${settle}.`,
      );
    }
    delete state.pending;
    return `${p.describe} is confirmed absent from ClickUp; it will be created`;
  }
  if (resolution !== undefined) {
    if (p.kind === "dependency" || !fresh.includes(resolution)) {
      throw new InvalidInputError(
        `--resolve-pending=${resolution} names no ${p.describe} in ClickUp made since the ` +
          `create was sent (new matching ids: ${fresh.join(", ") || "none"})`,
      );
    }
    delete state.pending;
    recordId(state, p, resolution);
    return `recorded ${p.describe} as ClickUp id ${resolution}, as --resolve-pending says`;
  }

  if (fresh.length === 1) {
    delete state.pending;
    recordId(state, p, fresh[0]);
    return `found ${p.describe} from an interrupted run already in ClickUp, so it is not created again`;
  }
  const already = p.existing.length > 0
    ? ` It ignored ${p.existing.length} record(s) of that name that were there before the ` +
      `create was sent (ids ${p.existing.join(", ")}).`
    : "";
  if (fresh.length === 0) {
    throw new RefusalError(
      `an earlier --apply saved ${p.describe} as pending, and ClickUp shows no record of it ` +
        `made since then.${already} The request may not have been sent, may have failed, or may ` +
        `still be completing, so it stays pending. Wait a minute and re-run --apply. If it is ` +
        `still missing, check ClickUp: if you find the record this tool created, pass its id ` +
        `with ${settle}; once you are sure it was not created, re-run with ` +
        `--apply --resolve-pending=${RESOLVE_NONE} to create it.`,
    );
  }
  throw new RefusalError(
    `an earlier --apply saved ${p.describe} as pending, and ClickUp now holds ` +
      `${fresh.length} records of that name made since then (ids ${fresh.join(", ")}).` +
      `${already} It stays pending. Check each one in ClickUp to tell which this tool created, ` +
      `then re-run with ${settle}. Remove a record only after you have confirmed it is a ` +
      `duplicate.`,
  );
}

// ---------- CLI ----------

export function parseArgs(
  args: string[],
): { apply: boolean; help: boolean; resolvePending?: string } {
  let apply = false;
  let dryRun = false;
  let help = false;
  let resolvePending: string | undefined;
  for (const arg of args) {
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg.startsWith("--resolve-pending=") && arg.length > "--resolve-pending=".length) {
      resolvePending = arg.slice("--resolve-pending=".length);
    } else throw new InvalidInputError(`unknown argument "${arg}"\n\n${USAGE}`);
  }
  if (apply && dryRun) throw new InvalidInputError("--apply and --dry-run cannot be combined");
  if (resolvePending !== undefined && !apply) {
    throw new InvalidInputError("--resolve-pending needs --apply");
  }
  return { apply, help, resolvePending };
}

export async function run(args: string[], deps: Deps): Promise<number> {
  let token: string | undefined;
  // What the state record holds if the run stops here; printed after a refusal while applying.
  let resume = "";
  let lock: Deno.FsFile | undefined;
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

    // Held from before the state record is read until the run has saved to it for the last time.
    if (opts.apply) lock = await lockBoard(dir);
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

    if (opts.resolvePending !== undefined && state.pending === undefined) {
      throw new InvalidInputError("--resolve-pending was given, but nothing is pending");
    }

    token = await loadToken(deps.env, dir);
    const client = new ClickUpClient(token, deps);
    const target = await resolveTarget(client, board, state);
    const where = `Workspace "${target.workspace.name}", Space "${target.space.name}"`;
    const mode = opts.apply ? "[apply]" : "[dry-run]";
    const settled = await reconcilePending(client, state, opts.resolvePending);
    if (settled !== null) {
      // A dry-run keeps the result in memory only; --apply saves it before creating anything.
      if (opts.apply) await saveState(statePath, state);
      deps.log(`${mode} ${settled}`);
    }
    const steps = planSteps(board, state, target);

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
    state.workspaceId = target.workspace.id;
    state.spaceId = target.space.id;
    const rerun = "re-run --apply to continue.";
    for (const [i, step] of steps.entries()) {
      const { pending: draft, path, body } = step.prepare();
      resume = `${step.describe} was not sent; ${rerun}`;
      // Records of the same name that are already there can never be taken for this create.
      const existing = draft.kind === "dependency" ? [] : await findMatches(client, draft);
      const pending: Pending = { ...draft, existing };
      // Saved before the request: a lost response or a failed write below leaves the create
      // marked pending, and the next run checks ClickUp for it instead of sending it again.
      state.pending = pending;
      await saveState(statePath, state);
      resume = `The result of ${step.describe} is unknown, so it stays marked pending in the ` +
        `state record; the next --apply checks ClickUp for it before creating anything.`;
      let res: Json;
      try {
        res = await client.request("POST", path, body);
      } catch (e) {
        // A 4xx answer (other than a timeout) means ClickUp refused the create: nothing to find.
        if (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408) {
          delete state.pending;
          await saveState(statePath, state);
          resume = `ClickUp refused ${step.describe}, so it was not created; ${rerun}`;
        }
        throw e;
      }
      resume = `ClickUp accepted ${step.describe} but its answer did not identify the new ` +
        `record, so it stays marked pending in the state record; the next --apply checks ` +
        `ClickUp for it.`;
      const id = createdId(pending, res);
      recordId(state, pending, id);
      delete state.pending;
      resume = `ClickUp created ${step.describe} (id ${id}), but the state record could not ` +
        `record it; the record still marks it pending, and the next --apply finds it in ` +
        `ClickUp and records it instead of creating it again.`;
      await saveState(statePath, state);
      resume = "";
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
    deps.error(`clc:clickup-setup: refused: ${message}${resume ? `\n${resume}` : ""}`);
    return EXIT_REFUSED;
  } finally {
    lock?.close();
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
