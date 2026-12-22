/** Private checkpoint metadata. No file contents, prompts or provider output. */
import type { Assignment } from "./record.ts";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";

export interface WorkDestination {
  repository: string;
  branch: string;
  target: string;
  targetTip: string;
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

export interface WorkInventory {
  handoffId: string;
  turn: string;
  destination: WorkDestination;
  head: string;
  base: string;
  commits: string[];
  entries: WorkEntry[];
  excluded: number;
}

export const REPORT_WORK =
  "Report the exact repository-relative files you changed. Register each separate .patch or .diff with the coordinator as you create it, even when Git is clean. Use a checkout-relative path or an absolute path under <checkout>.patches/ outside the checkout. Send paths only, never contents.";

export function safeWorkPath(path: string): boolean {
  return !!path && path.length <= 4096 && !/[\\\p{Cc}]/u.test(path) &&
    !path.split("/").some((p) =>
      !p || p === "." || p === ".." ||
      /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|node_modules|dist|build|coverage|cov_profile|generated|vendor|target|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|p12|pfx|key|jks|map)|.*\.generated\..*)$/i
        .test(p) ||
      /(?:^|[-_.])(?:secrets?|credentials?|passwords?|tokens?|private[-_]?keys?)(?:[-_.]|$)/i.test(
        p,
      )
    ) &&
    !findCredentialLiteral(path, { strict: true });
}

export function safePatchPath(path: string, checkout: string): boolean {
  const root = checkout + ".patches/";
  return /\.(patch|diff)$/i.test(path) &&
    safeWorkPath(path.startsWith(root) ? path.slice(root.length) : path);
}

const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const shape = (v: object, keys: string) =>
  !!v && typeof v === "object" &&
  Object.keys(v).sort().join(" ") === keys;

export function validInventory(a: Assignment): boolean {
  const v = a.inventory!;
  if (
    !shape(v, "base commits destination entries excluded handoffId head turn") ||
    !a.worktree || a.skill === "pr-review" || !a.handoffs.some((h) => h.id === v.handoffId) ||
    typeof v.turn !== "string" || !/^(?:handoff|continuation):[0-9a-f-]+$/i.test(v.turn) ||
    (v.turn.startsWith("handoff:") && v.turn !== "handoff:" + v.handoffId) ||
    !sha(v.head) || !sha(v.base) || !Number.isSafeInteger(v.excluded) || v.excluded < 0 ||
    !Array.isArray(v.commits) || !v.commits.every(sha) ||
    new Set(v.commits).size !== v.commits.length ||
    (v.commits.at(-1) ?? v.base) !== v.head || !Array.isArray(v.entries)
  ) return false;
  const d = v.destination;
  if (
    !d || !shape(
      d,
      d.pr === undefined
        ? "branch remote repository target targetTip"
        : "branch pr remote repository target targetTip",
    ) ||
    d.repository !== a.repository || !sha(d.targetTip) || !(d.remote === null || sha(d.remote)) ||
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
  return v.entries.every((e) => {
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
}
