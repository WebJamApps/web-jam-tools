/** Create a separate checkout after an assessment and ownership checks have been locked. */
import { join } from "@std/path";
import { readGitEvidence } from "../director/progress.ts";
import type { PrerequisiteEvidence } from "./prerequisite.ts";

async function line(repo: string, args: string[]): Promise<string> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readGitEvidence(repo, args));
  return text.trimEnd();
}

function refs(text: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!text) return result;
  for (const row of text.split("\n")) {
    const match = /^([0-9a-f]{40})\trefs\/heads\/(.+)$/.exec(row);
    if (!match || result.has(match[2])) throw new Error("Remote branch evidence is malformed");
    result.set(match[2], match[1]);
  }
  return result;
}

/**
 * The caller must hold the issue ownership lock and have rechecked issue, worker, reviewer,
 * claims and the assessment. This function never updates a prerequisite branch.
 */
export async function verifyDependentDestination(
  evidence: PrerequisiteEvidence,
  repoDir: string,
  surface: "codex" | "claude" | "agy",
  options: { verifyOrigin?: (url: string, repository: string) => boolean } = {},
): Promise<{ branch: string; start: string; target: string }> {
  const target = evidence.candidate?.headBranch ?? "dev";
  const start = evidence.candidate?.head ?? evidence.dev;
  if (!/^[0-9a-f]{40}$/.test(start) || !/^[0-9a-f]{40}$/.test(evidence.dev)) {
    throw new Error("Starting commit is unverified");
  }
  const number = evidence.target.ref.number;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid issue number");
  const slug = evidence.target.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "task";
  if (!["codex", "claude", "agy"].includes(surface)) throw new Error("Invalid working surface");
  const branch = `${surface}/${number}-${slug}`;
  const origin = await line(repoDir, ["remote", "get-url", "origin"]);
  const verifyOrigin = options.verifyOrigin ?? ((url: string, repository: string) => {
    const expected = repository.toLowerCase();
    return [
      `https://github.com/${expected}`,
      `https://github.com/${expected}.git`,
      `git@github.com:${expected}`,
      `git@github.com:${expected}.git`,
    ].includes(url.toLowerCase());
  });
  if (!verifyOrigin(origin, evidence.repository)) {
    throw new Error("Repository origin is unverified");
  }
  const belongsToIssue = new RegExp(`^(?:agy|gemini|claude|codex)/${number}(?:-|$)`);
  const current = refs(await line(repoDir, ["ls-remote", "--heads", "origin"]));
  if (current.get("dev") !== evidence.dev || current.get(target) !== start) {
    throw new Error("The verified starting branch or dev moved");
  }
  if ([...current.keys()].some((name) => belongsToIssue.test(name))) {
    throw new Error("Existing remote issue work needs reconciliation");
  }
  const local = await line(repoDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]);
  if (local.split("\n").some((name) => belongsToIssue.test(name))) {
    throw new Error("Existing local issue work needs reconciliation");
  }
  return { branch, start, target };
}

/** The caller keeps the ownership lock and rechecks the same facts immediately before this call. */
export async function createDependentCheckout(
  evidence: PrerequisiteEvidence,
  repoDir: string,
  worktreeRoot: string,
  surface: "codex" | "claude" | "agy",
  options: { verifyOrigin?: (url: string, repository: string) => boolean } = {},
): Promise<{ branch: string; path: string; start: string; target: string }> {
  const { branch, start, target } = await verifyDependentDestination(
    evidence,
    repoDir,
    surface,
    options,
  );
  const number = evidence.target.ref.number;
  const belongsToIssue = new RegExp(`^(?:agy|gemini|claude|codex)/${number}(?:-|$)`);
  await line(repoDir, ["fetch", "--no-tags", "origin", `refs/heads/${target}`]);
  if (await line(repoDir, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]) !== start) {
    throw new Error("Fetched starting commit changed");
  }
  const latest = refs(await line(repoDir, ["ls-remote", "--heads", "origin"]));
  if (
    latest.get("dev") !== evidence.dev || latest.get(target) !== start ||
    [...latest.keys()].some((name) => belongsToIssue.test(name))
  ) {
    throw new Error("Branch evidence changed during setup");
  }
  await Deno.mkdir(worktreeRoot, { recursive: true, mode: 0o700 });
  const path = await Deno.makeTempDir({ dir: worktreeRoot, prefix: `issue-${number}-` });
  try {
    await line(repoDir, ["worktree", "add", "-b", branch, path, start]);
  } catch {
    // A failed Git command can leave a registration even when the directory looks empty.
    throw new Error(`Worktree creation failed; preserve ${path} for recovery`);
  }
  if (
    await line(path, ["rev-parse", "--verify", "HEAD^{commit}"]) !== start ||
    await line(path, ["symbolic-ref", "--short", "HEAD"]) !== branch
  ) {
    throw new Error("Created checkout does not match the verified start");
  }
  const after = refs(await line(repoDir, ["ls-remote", "--heads", "origin"]));
  if (after.get("dev") !== evidence.dev || after.get(target) !== start) {
    throw new Error(`The starting branch moved; preserve ${path} and reassess`);
  }
  return { branch, path: join(path), start, target };
}
