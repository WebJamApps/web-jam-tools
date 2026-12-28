/** Read-only inspection of one handoff. The worker's file list limits selection,
 * never supplies a checkout, Git ref, object ID or destination. */
import { join } from "@std/path";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";
import {
  omitReasonForPatchPath,
  omitReasonForWorkPath,
  validPatchPathSyntax,
  validWorkPathSyntax,
  type WorkDestination,
  type WorkEntry,
  type WorkInventory,
  type WorkOmission,
  type WorkOmissionReason,
} from "./inventory_record.ts";
import { readGitEvidence } from "./progress.ts";
import { githubOriginMatches } from "./origin.ts";

const decode = (b: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
const MAX = 32 * 1024 * 1024;
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsafe or incomplete work inventory");
}

export interface WorkReport {
  files: string[];
  patches: string[];
}

export function parseWorkReport(value: unknown, checkout: string): WorkReport {
  const v = value as WorkReport;
  requireEvidence(
    v && Object.keys(v).sort().join(",") === "files,patches" &&
      Array.isArray(v.files) && Array.isArray(v.patches),
  );
  const all = [...v.files, ...v.patches];
  requireEvidence(
    all.length <= 4096 && new Set(all).size === all.length &&
      all.every((p) => typeof p === "string") && v.files.every(validWorkPathSyntax) &&
      v.patches.every((p) => validPatchPathSyntax(p, checkout)),
  );
  return { files: v.files.toSorted(), patches: v.patches.toSorted() };
}

type InspectedFile =
  | { kind: "ok"; bytes: Uint8Array<ArrayBuffer>; mode: "100644" | "100755" }
  | { kind: "missing" }
  | { kind: "too-large" };

// Resolve and compare the opened file itself before reading it. A replaced
// component, linked file or unstable read cannot be reported as a saved patch.
async function inspectFile(path: string, remaining: number): Promise<InspectedFile> {
  const stat = async () => {
    const f = await Deno.lstat(path);
    requireEvidence(
      f.isFile && f.nlink === 1 && f.ino !== null && await Deno.realPath(path) === path,
    );
    return f;
  };
  let before: Deno.FileInfo;
  try {
    before = await stat();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "missing" };
    throw error;
  }
  if (before.size > remaining) return { kind: "too-large" };
  const identity = (s: Deno.FileInfo) =>
    [s.dev, s.ino, s.size, s.mtime?.getTime(), s.ctime?.getTime(), s.mode, s.nlink].join(":");
  using file = await Deno.open(path, { read: true });
  const stable = async () => {
    requireEvidence(
      identity(before) === identity(await file.stat()) &&
        identity(before) === identity(await stat()),
    );
  };
  await stable();
  const bytes = new Uint8Array(before.size);
  let offset = 0;
  while (offset < bytes.length) {
    const read = await file.read(bytes.subarray(offset));
    requireEvidence(read);
    offset += read;
  }
  await stable();
  return {
    kind: "ok",
    bytes,
    mode: ((before.mode ?? 0) & 0o100) ? "100755" as const : "100644" as const,
  };
}

function hasSensitiveText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  let content: string;
  try {
    content = decode(bytes);
  } catch {
    return false;
  }
  return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(content) ||
    Boolean(findCredentialLiteral(content, { strict: true }));
}

type Snapshot = Pick<
  WorkInventory,
  "head" | "base" | "targetMoved" | "commits" | "entries" | "omitted" | "incomplete" | "excluded"
>;
export async function readWorkSnapshot(
  cwd: string,
  branch: string,
  destination: WorkDestination,
  report: WorkReport,
): Promise<Snapshot> {
  try {
    const { files, patches } = parseWorkReport(report, cwd);
    const git = async (...args: string[]) => decode(await readGitEvidence(cwd, args));
    const line = async (...args: string[]) => (await git(...args)).trimEnd();
    const hasCommit = async (commit: string): Promise<boolean> => {
      try {
        await readGitEvidence(cwd, ["cat-file", "-e", `${commit}^{commit}`]);
        return true;
      } catch {
        return false;
      }
    };
    const tryRef = async (ref: string): Promise<string | null> => {
      try {
        const value = await line("rev-parse", "--verify", `${ref}^{commit}`);
        return /^[0-9a-f]{40}$/.test(value) ? value : null;
      } catch {
        return null;
      }
    };
    requireEvidence(
      await Deno.realPath(cwd) === cwd && await line("rev-parse", "--show-toplevel") === cwd &&
        await line("symbolic-ref", "--short", "HEAD") === branch &&
        githubOriginMatches(await line("remote", "get-url", "origin"), destination.repository),
    );
    const head = await line("rev-parse", "--verify", "HEAD^{commit}");
    const { remote, targetTip, recordedTargetTip } = destination;
    requireEvidence(
      [head, targetTip, remote ?? targetTip, recordedTargetTip ?? targetTip].every((s) =>
        /^[0-9a-f]{40}$/.test(s)
      ),
    );
    if (remote !== null) requireEvidence(await hasCommit(remote));

    let localTarget: string | null = null;
    if (await hasCommit(targetTip)) {
      localTarget = targetTip;
    } else if (recordedTargetTip && await hasCommit(recordedTargetTip)) {
      localTarget = recordedTargetTip;
    } else {
      localTarget = await tryRef(`refs/remotes/origin/${destination.target}`) ??
        await tryRef(`refs/heads/${destination.target}`) ??
        remote;
    }
    requireEvidence(localTarget && await hasCommit(localTarget));
    const targetMoved = Boolean(destination.targetMoved || localTarget !== targetTip);

    // Rebased repairs can have a different ancestor from their source branch.
    const base = remote === head ? head : await line("merge-base", head, localTarget);
    const commits = (await line(
      "rev-list",
      "--reverse",
      "--topo-order",
      head,
      "--not",
      localTarget,
      ...(remote ? [remote] : []),
    )).split("\n").filter(Boolean);
    const result: Snapshot = {
      head,
      base: commits.length ? base : head,
      targetMoved,
      commits,
      entries: [],
      omitted: [],
      incomplete: false,
      excluded: 0,
    };
    const omittedKeys = new Set<string>();
    const omittedPaths = new Set<string>();
    const omit = (layer: WorkOmission["layer"], path: string, reason: WorkOmissionReason) => {
      const k = `${layer}:${path}`;
      if (omittedKeys.has(k)) return;
      omittedKeys.add(k);
      omittedPaths.add(path);
      result.omitted.push({ layer, path, reason });
      result.incomplete = true;
    };

    const scope = new Set(files);
    const separate = new Set(patches);
    let remaining = MAX;
    const append = async (
      layer: WorkEntry["layer"],
      path: string,
      data?: InspectedFile,
    ) => {
      if (!data) {
        result.entries.push({ path, layer, mode: null, digest: null });
        return;
      }
      if (data.kind === "missing") {
        requireEvidence(layer === "patch");
        omit("patch", path, "missing-patch");
        return;
      }
      if (data.kind === "too-large" || data.bytes.length > remaining) {
        omit(layer, path, "size-limit");
        return;
      }
      const { bytes, mode } = data;
      if (hasSensitiveText(bytes)) {
        omit(layer, path, "sensitive-content");
        return;
      }
      remaining -= bytes.length;
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      result.entries.push({ path, layer, mode, digest });
    };
    // NUL-delimited raw diffs preserve whitespace and distinguish a deletion
    // from a replacement. Renames are two paths and both need scope checks.
    for (const layer of ["index", "working"] as const) {
      const raw = await git(
        "diff",
        "--raw",
        "-z",
        "--no-abbrev",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        ...(layer === "index" ? ["--cached", "HEAD"] : []),
        "--",
      );
      const fields = raw.split("\0");
      requireEvidence(fields.pop() === "" && fields.length % 2 === 0);
      for (let i = 0; i < fields.length; i += 2) {
        const path = fields[i + 1];
        const [, mode, , oid, status] = fields[i].split(" ");
        requireEvidence(["A", "M", "D", "T"].includes(status) && !separate.has(path));
        if (!scope.has(path)) {
          result.excluded++;
          continue;
        }
        const pathReason = omitReasonForWorkPath(path);
        if (pathReason) {
          omit(layer, path, pathReason);
          continue;
        }
        if (status === "D") {
          await append(layer, path);
          continue;
        }
        requireEvidence(mode === "100644" || mode === "100755");
        if (layer === "working") {
          const inspected = await inspectFile(join(cwd, path), remaining);
          requireEvidence(inspected.kind !== "missing");
          await append(layer, path, inspected);
        } else {
          requireEvidence(/^[0-9a-f]{40}$/.test(oid));
          const size = await line("cat-file", "-s", oid);
          requireEvidence(/^(0|[1-9]\d*)$/.test(size) && Number.isSafeInteger(Number(size)));
          if (Number(size) > remaining) {
            omit(layer, path, "size-limit");
            continue;
          }
          await append(layer, path, {
            kind: "ok",
            mode,
            bytes: await readGitEvidence(cwd, ["cat-file", "blob", oid]),
          });
        }
      }
    }
    const others = (await git("ls-files", "--others", "--exclude-standard", "-z")).split("\0");
    requireEvidence(others.pop() === "");
    for (const path of others) {
      if (separate.has(path)) continue;
      if (!scope.has(path)) {
        result.excluded++;
        continue;
      }
      const pathReason = omitReasonForWorkPath(path);
      if (pathReason) {
        omit("new", path, pathReason);
        continue;
      }
      const inspected = await inspectFile(join(cwd, path), remaining);
      requireEvidence(inspected.kind !== "missing");
      await append("new", path, inspected);
    }
    for (const path of files) {
      const pathReason = omitReasonForWorkPath(path);
      if (pathReason && !omittedPaths.has(path)) {
        omit("report", path, pathReason);
      }
    }
    for (const path of patches) {
      const pathReason = omitReasonForPatchPath(path, cwd);
      if (pathReason) {
        omit("patch", path, pathReason);
        continue;
      }
      const absolute = path.startsWith("/");
      if (!absolute) {
        requireEvidence(!await git("--literal-pathspecs", "ls-files", "-z", "--", path));
      }
      await append("patch", path, await inspectFile(absolute ? path : join(cwd, path), remaining));
    }
    return result;
  } catch {
    // File and Git errors can include names and command output.
    throw new Error(
      "Could not verify unpublished work. Preserve the checkout and registered patches.",
    );
  }
}
