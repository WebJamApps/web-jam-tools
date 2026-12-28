/** Private checkpoint metadata. No file contents, prompts or provider output. */
import type { Assignment } from "./record.ts";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";

export interface WorkDestination {
  repository: string;
  branch: string;
  target: string;
  targetTip: string;
  /** Recorded base commit when live targetTip moved without a local fetch. */
  recordedTargetTip?: string;
  /** True when live targetTip differs from the recorded or local target base. */
  targetMoved?: boolean;
  /** null only after verifying that the new branch does not exist. */
  remote: string | null;
  pr?: number;
}

/** Shared inputs for the publisher and draft helper. An inventory never authorizes a write. */
export interface PublicationAttempt {
  id: string;
  handoffId: string;
  destination: WorkDestination;
  commit: string;
  inventoryDigest: string;
}

export interface PublicationResult {
  attemptId: string;
  branchHead: string | null;
  draft?: {
    number: number;
    head: string;
    target: string;
    isDraft: boolean;
    descriptionDigest: string;
  };
  remainingLocal: boolean;
}

export interface WorkEntry {
  layer: "index" | "working" | "new" | "patch";
  path: string;
  /** A deletion has neither a mode nor a digest. */
  mode: "100644" | "100755" | null;
  digest: string | null;
}

export type WorkOmissionReason =
  | "sensitive-path"
  | "generated-output"
  | "sensitive-content"
  | "size-limit"
  | "missing-patch";

export interface WorkOmission {
  layer: WorkEntry["layer"] | "report";
  path: string;
  reason: WorkOmissionReason;
}

export interface WorkInventory {
  handoffId: string;
  turn: string;
  destination: WorkDestination;
  head: string;
  base: string;
  targetMoved: boolean;
  commits: string[];
  entries: WorkEntry[];
  omitted: WorkOmission[];
  incomplete: boolean;
  excluded: number;
}

export const REPORT_WORK =
  "Report the exact repository-relative files you changed. Register each separate .patch or .diff with the coordinator as you create it, even when Git is clean. Use a checkout-relative path or an absolute path under <checkout>.patches/ outside the checkout. Send paths only, never contents.";

/** Resolve each path in handoff order; registration starts a new patch lifecycle. */
export function patchStates(
  handoffs: readonly {
    registeredPatches?: string[];
    retiredPatches?: Array<{ path: string; disposition: "applied" | "discarded" }>;
  }[],
): Map<string, "active" | "applied" | "discarded"> {
  const states = new Map<string, "active" | "applied" | "discarded">();
  for (const handoff of handoffs) {
    for (const path of handoff.registeredPatches ?? []) states.set(path, "active");
    for (const item of handoff.retiredPatches ?? []) states.set(item.path, item.disposition);
  }
  return states;
}

const GENERATED_SEGMENT_RE =
  /^(?:node_modules|dist|build|coverage|cov_profile|generated|vendor|target|.*\.map|.*\.generated\..*)$/i;
const STRICT_SENSITIVE_SEGMENT_RE =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|p12|pfx|key|jks|token))$/i;
const SENSITIVE_KEYWORD_RE =
  /(?:^|[-_.])(?:secrets?|credentials?|passwords?|tokens?|private[-_]?keys?)(?:[-_.]|$)/i;
const ORDINARY_TEXT_OR_ASSET_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|md|txt|sh|bash|zsh|py|go|rs|java|rb|php|css|scss|html|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|eot|pdf|yml|yaml)$/i;

/** Structural path validation only (traversal, control chars, `.git`, credential in path name). */
export function validWorkPathSyntax(path: string): boolean {
  return !!path && path.length <= 4096 && !/[\\\p{Cc}]/u.test(path) &&
    !path.split("/").some((p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git") &&
    !findCredentialLiteral(path, { strict: true });
}

/** Classify a syntactically valid work path as generated or sensitive, or null if copyable. */
export function omitReasonForWorkPath(
  path: string,
): "generated-output" | "sensitive-path" | null {
  const segments = path.split("/");
  const ordinary = ORDINARY_TEXT_OR_ASSET_EXT_RE.test(segments.at(-1) ?? "");
  for (const p of segments) {
    if (GENERATED_SEGMENT_RE.test(p)) return "generated-output";
    if (STRICT_SENSITIVE_SEGMENT_RE.test(p)) return "sensitive-path";
    if (SENSITIVE_KEYWORD_RE.test(p) && !ordinary) {
      return "sensitive-path";
    }
  }
  return null;
}

export function safeWorkPath(path: string): boolean {
  return validWorkPathSyntax(path) && omitReasonForWorkPath(path) === null;
}

/** Structural patch path validation against a known checkout path. */
export function validPatchPathSyntax(path: string, checkout: string): boolean {
  if (!/\.(patch|diff)$/i.test(path)) return false;
  if (path.startsWith("/")) {
    if (!checkout) return false;
    const root = checkout + ".patches/";
    return path.startsWith(root) && validWorkPathSyntax(path.slice(root.length));
  }
  return validWorkPathSyntax(path);
}

/** Structural patch path validation before the assignment's checkout path is observed. */
export function validPendingPatchPathSyntax(path: string): boolean {
  if (!/\.(patch|diff)$/i.test(path)) return false;
  if (!path.startsWith("/")) return validWorkPathSyntax(path);
  const marker = ".patches/";
  const idx = path.indexOf(marker);
  if (idx <= 1) return false;
  const dirPrefix = path.slice(1, idx);
  const rel = path.slice(idx + marker.length);
  return validWorkPathSyntax(dirPrefix) && validWorkPathSyntax(rel);
}

export function omitReasonForPatchPath(
  path: string,
  checkout: string,
): "generated-output" | "sensitive-path" | null {
  const root = checkout ? checkout + ".patches/" : "";
  const rel = root && path.startsWith(root) ? path.slice(root.length) : path;
  return omitReasonForWorkPath(rel);
}

export function safePatchPath(path: string, checkout: string): boolean {
  return validPatchPathSyntax(path, checkout) && omitReasonForPatchPath(path, checkout) === null;
}

const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const shape = (v: object, keys: string) =>
  !!v && typeof v === "object" &&
  Object.keys(v).sort().join(" ") === keys;

const OMISSION_REASONS = new Set<WorkOmissionReason>([
  "sensitive-path",
  "generated-output",
  "sensitive-content",
  "size-limit",
  "missing-patch",
]);

export function validInventory(a: Assignment): boolean {
  const v = a.inventory!;
  if (
    !shape(
      v,
      "base commits destination entries excluded handoffId head incomplete omitted targetMoved turn",
    ) ||
    !a.worktree || a.skill === "pr-review" || !a.handoffs.some((h) => h.id === v.handoffId) ||
    typeof v.turn !== "string" || !/^(?:handoff|continuation):[0-9a-f-]+$/i.test(v.turn) ||
    (v.turn.startsWith("handoff:") && v.turn !== "handoff:" + v.handoffId) ||
    !sha(v.head) || !sha(v.base) || typeof v.targetMoved !== "boolean" ||
    typeof v.incomplete !== "boolean" || !Number.isSafeInteger(v.excluded) || v.excluded < 0 ||
    !Array.isArray(v.commits) || !v.commits.every(sha) ||
    new Set(v.commits).size !== v.commits.length ||
    (v.commits.at(-1) ?? v.base) !== v.head || !Array.isArray(v.entries) ||
    !Array.isArray(v.omitted) || v.incomplete !== (v.omitted.length > 0)
  ) return false;
  const d = v.destination;
  const allowedDestKeys = new Set([
    "branch",
    "pr",
    "recordedTargetTip",
    "remote",
    "repository",
    "target",
    "targetMoved",
    "targetTip",
  ]);
  if (
    !d || typeof d !== "object" ||
    !Object.keys(d).every((k) => allowedDestKeys.has(k)) ||
    d.repository !== a.repository || !sha(d.targetTip) ||
    (d.recordedTargetTip !== undefined && !sha(d.recordedTargetTip)) ||
    (d.targetMoved !== undefined && typeof d.targetMoved !== "boolean") ||
    !(d.remote === null || sha(d.remote)) ||
    ![d.target, d.branch].every((x) =>
      typeof x === "string" && /^[\w./-]+$/.test(x) && !x.includes("..")
    ) ||
    d.branch === d.target || ["dev", "main"].includes(d.branch) ||
    (d.pr !== undefined && d.pr !== a.pullRequest?.number) ||
    (a.skill === "work-issue"
      ? !d.branch.startsWith("agy/" + a.number + "-")
      : d.pr !== a.number || !d.remote)
  ) return false;
  const seen = new Set<string>();
  const entriesOk = v.entries.every((e) => {
    if (
      !shape(e, "digest layer mode path") ||
      !["index", "working", "new", "patch"].includes(e.layer) ||
      typeof e.path !== "string" ||
      !(e.layer === "patch" ? safePatchPath(e.path, a.worktree!) : safeWorkPath(e.path))
    ) return false;
    const key = e.layer + ":" + e.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return e.digest === null
      ? e.mode === null && ["index", "working"].includes(e.layer)
      : typeof e.digest === "string" && /^[a-f0-9]{64}$/.test(e.digest) &&
        (e.mode === "100644" || e.mode === "100755");
  });
  if (!entriesOk) return false;
  const seenOmitted = new Set<string>();
  return v.omitted.every((o) => {
    if (
      !shape(o, "layer path reason") ||
      !["index", "working", "new", "patch", "report"].includes(o.layer) ||
      typeof o.path !== "string" ||
      !OMISSION_REASONS.has(o.reason) ||
      !(o.layer === "patch"
        ? validPatchPathSyntax(o.path, a.worktree!)
        : validWorkPathSyntax(o.path))
    ) return false;
    const key = o.layer + ":" + o.path;
    if (seenOmitted.has(key)) return false;
    seenOmitted.add(key);
    return true;
  });
}
