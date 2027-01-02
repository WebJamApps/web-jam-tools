/** Standalone setup claims share Director's ownership lock. Callers hold that lock. */
import { join } from "@std/path";
import { issueKey, type IssueRef, parseIssueRef } from "../director/discovery.ts";

export interface StandaloneClaim {
  version: 1;
  issue: string;
  repository: string;
  session: string;
  attempt: string;
  reviewer: string;
  worker: string;
  state: "reserved" | "checkout";
  branch?: string;
  path?: string;
  publishedHead?: string;
  publishedBase?: string;
  deliveredAttempt?: string;
}

async function pathFor(stateDir: string, issue: IssueRef): Promise<string> {
  if (!stateDir.startsWith("/")) throw new Error("Director state directory is unavailable");
  const key = issueKey(issue);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  const name = [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return join(stateDir, "standalone-claims", name + ".json");
}

/** A malformed or unreadable claim is a hold, never proof that the issue is free. */
export async function readStandaloneClaim(
  stateDir: string,
  issue: IssueRef,
): Promise<StandaloneClaim | undefined> {
  const path = await pathFor(stateDir, issue);
  try {
    const directory = path.slice(0, path.lastIndexOf("/"));
    const parent = await Deno.lstat(directory);
    if (
      !parent.isDirectory || parent.isSymlink || parent.uid !== Deno.uid() ||
      parent.mode === null || (parent.mode & 0o077) || await Deno.realPath(directory) !== directory
    ) {
      throw new Error("Standalone claim directory is not private");
    }
    const stat = await Deno.lstat(path);
    if (
      !stat.isFile || stat.isSymlink || stat.uid !== Deno.uid() || stat.mode === null ||
      (stat.mode & 0o077)
    ) {
      throw new Error("Standalone claim is not private");
    }
    const raw: unknown = JSON.parse(await Deno.readTextFile(path));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid claim");
    const claim = raw as Partial<StandaloneClaim>;
    if (
      claim.version !== 1 || claim.issue !== issueKey(issue) ||
      typeof claim.repository !== "string" ||
      typeof claim.session !== "string" || !claim.session ||
      typeof claim.reviewer !== "string" || !claim.reviewer || typeof claim.worker !== "string" ||
      !claim.worker ||
      !/^[0-9a-f]{32}$/.test(claim.attempt ?? "") ||
      !["reserved", "checkout"].includes(claim.state ?? "") ||
      ((claim.publishedHead !== undefined || claim.publishedBase !== undefined) &&
        (!/^[0-9a-f]{40}$/.test(claim.publishedHead ?? "") ||
          !/^[0-9a-f]{40}$/.test(claim.publishedBase ?? "") || claim.state !== "checkout")) ||
      (claim.deliveredAttempt !== undefined && claim.deliveredAttempt !== claim.attempt) ||
      (claim.state === "checkout" &&
        (typeof claim.branch !== "string" || typeof claim.path !== "string"))
    ) {
      throw new Error("Invalid standalone claim");
    }
    return claim as StandaloneClaim;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw new Error("Standalone ownership cannot be verified");
  }
}

/** Save an already verified remote child head and its assessed base under the ownership lock. */
export async function recordStandalonePublication(
  stateDir: string,
  issue: IssueRef,
  session: string,
  attempt: string,
  head: string,
  base: string,
): Promise<void> {
  const current = await readStandaloneClaim(stateDir, issue);
  if (
    !current || current.state !== "checkout" || current.session !== session ||
    current.attempt !== attempt || !/^[0-9a-f]{40}$/.test(head) ||
    !/^[0-9a-f]{40}$/.test(base)
  ) throw new Error("Dependent publication owner changed");
  const path = await pathFor(stateDir, issue);
  const pending = path + "." + crypto.randomUUID() + ".tmp";
  const file = await Deno.open(pending, { write: true, createNew: true, mode: 0o600 });
  try {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ ...current, publishedHead: head, publishedBase: base }) + "\n",
    );
    let offset = 0;
    while (offset < bytes.length) offset += await file.write(bytes.subarray(offset));
    await file.sync();
  } finally {
    file.close();
  }
  await Deno.rename(pending, path);
}

/** Reserve once, before any issue or branch mutation. Never replace an existing claim. */
export async function reserveStandaloneClaim(
  stateDir: string,
  issue: IssueRef,
  repository: string,
  session: string,
  attempt: string,
  reviewer: string,
  worker: string,
): Promise<void> {
  issueKey({ repo: repository, number: 1 });
  if (!session || !reviewer || !worker || !/^[0-9a-f]{32}$/.test(attempt)) {
    throw new Error("Invalid standalone owner");
  }
  const path = await pathFor(stateDir, issue);
  const directory = path.slice(0, path.lastIndexOf("/"));
  await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await Deno.lstat(directory);
  if (
    !stat.isDirectory || stat.isSymlink || stat.uid !== Deno.uid() || stat.mode === null ||
    (stat.mode & 0o077) || await Deno.realPath(directory) !== directory
  ) {
    throw new Error("Standalone claim directory is not private");
  }
  const record: StandaloneClaim = {
    version: 1,
    issue: issueKey(issue),
    repository,
    session,
    attempt,
    reviewer,
    worker,
    state: "reserved",
  };
  const file = await Deno.open(path, { write: true, createNew: true, mode: 0o600 });
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(record) + "\n");
    let offset = 0;
    while (offset < bytes.length) offset += await file.write(bytes.subarray(offset));
    await file.sync();
  } finally {
    file.close();
  }
}

/** Attach the checkout after verifying its exact branch and path. The ownership lock stays held. */
export async function recordStandaloneCheckout(
  stateDir: string,
  issue: IssueRef,
  session: string,
  attempt: string,
  checkout: { path: string; branch: string },
): Promise<void> {
  const current = await readStandaloneClaim(stateDir, issue);
  const branch = /^(?:codex|claude|agy)\/([1-9][0-9]*)-[a-z0-9-]+$/.exec(checkout.branch);
  if (
    !current || current.state !== "reserved" || current.session !== session ||
    current.attempt !== attempt || !checkout.path.startsWith("/") || !branch ||
    Number(branch[1]) !== issue.number
  ) {
    throw new Error("Standalone checkout does not match its owner");
  }
  const real = await Deno.realPath(checkout.path);
  if (real !== checkout.path) throw new Error("Standalone checkout path is ambiguous");
  const result = await new Deno.Command("git", {
    args: ["symbolic-ref", "--short", "HEAD"],
    cwd: real,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || new TextDecoder().decode(result.stdout).trim() !== checkout.branch) {
    throw new Error("Standalone checkout branch changed");
  }
  const path = await pathFor(stateDir, issue);
  const pending = path + "." + crypto.randomUUID() + ".tmp";
  const file = await Deno.open(pending, { write: true, createNew: true, mode: 0o600 });
  try {
    const text = JSON.stringify({ ...current, state: "checkout", ...checkout }) + "\n";
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    while (offset < bytes.length) offset += await file.write(bytes.subarray(offset));
    await file.sync();
  } finally {
    file.close();
  }
  await Deno.rename(pending, path);
}

/** Replace only the assessment of the same claimed checkout while its ownership lock is held. */
export async function replaceStandaloneAssessment(
  stateDir: string,
  issue: IssueRef,
  session: string,
  priorAttempt: string,
  nextAttempt: string,
  delivered = false,
): Promise<void> {
  const current = await readStandaloneClaim(stateDir, issue);
  if (
    !current || current.state !== "checkout" || current.session !== session ||
    current.attempt !== priorAttempt || !/^[0-9a-f]{32}$/.test(nextAttempt)
  ) throw new Error("Standalone assessment owner changed");
  const path = await pathFor(stateDir, issue);
  const pending = path + "." + crypto.randomUUID() + ".tmp";
  const file = await Deno.open(pending, { write: true, createNew: true, mode: 0o600 });
  try {
    const { deliveredAttempt: _oldDelivery, ...record } = current;
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        ...record,
        attempt: nextAttempt,
        ...(delivered ? { deliveredAttempt: nextAttempt } : {}),
      }) + "\n",
    );
    let offset = 0;
    while (offset < bytes.length) offset += await file.write(bytes.subarray(offset));
    await file.sync();
  } finally {
    file.close();
  }
  await Deno.rename(pending, path);
}

async function allClaims(stateDir: string): Promise<StandaloneClaim[]> {
  const directory = join(stateDir, "standalone-claims");
  const claims: StandaloneClaim[] = [];
  try {
    const stat = await Deno.lstat(directory);
    if (
      !stat.isDirectory || stat.isSymlink || stat.uid !== Deno.uid() || stat.mode === null ||
      (stat.mode & 0o077) || await Deno.realPath(directory) !== directory
    ) {
      throw new Error("Standalone ownership directory is not private");
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  try {
    for await (const entry of Deno.readDir(directory)) {
      if (!/^[0-9a-f]{64}\.json$/.test(entry.name) || !entry.isFile) {
        throw new Error("Standalone ownership is incomplete");
      }
      const raw: unknown = JSON.parse(await Deno.readTextFile(join(directory, entry.name)));
      if (
        !raw || typeof raw !== "object" || Array.isArray(raw) ||
        typeof (raw as { issue?: unknown }).issue !== "string"
      ) {
        throw new Error("Standalone ownership is malformed");
      }
      const ref = parseIssueRef((raw as { issue: string }).issue);
      const expected = await pathFor(stateDir, ref);
      if (expected !== join(directory, entry.name)) {
        throw new Error("Standalone ownership is misnamed");
      }
      const claim = await readStandaloneClaim(stateDir, ref);
      if (!claim) throw new Error("Standalone ownership disappeared");
      claims.push(claim);
    }
  } catch {
    throw new Error("Standalone ownership cannot be read completely");
  }
  return claims;
}

/** Find the recorded owner for an issue branch without accepting a caller-supplied claim path. */
export async function claimForCheckout(
  stateDir: string,
  repository: string | undefined,
  branch: string,
  checkout: string,
): Promise<StandaloneClaim | undefined> {
  const match = /^(?:codex|claude|agy|gemini)\/([1-9][0-9]*)(?:-|$)/.exec(branch);
  const actualPath = await Deno.realPath(checkout);
  const matches = (await allClaims(stateDir)).filter((claim) => {
    const pathMatches = claim.path === actualPath;
    const issueMatches = match !== null && repository !== undefined &&
      claim.repository.toLowerCase() === repository.toLowerCase() &&
      parseIssueRef(claim.issue).number === Number(match[1]);
    if (!pathMatches && !issueMatches) return false;
    if (claim.state !== "checkout" || claim.branch !== branch || !pathMatches) {
      throw new Error("A standalone claim for this issue needs reconciliation");
    }
    return true;
  });
  if (matches.length > 1) throw new Error("Standalone ownership is ambiguous");
  return matches[0];
}

/** Match a live PR source to its saved checkout; a reserved but unverified checkout stays held. */
export async function claimForBranch(
  stateDir: string,
  repository: string,
  branch: string,
): Promise<StandaloneClaim | undefined> {
  const number = /^(?:codex|claude|agy|gemini)\/([1-9][0-9]*)(?:-|$)/.exec(branch)?.[1];
  if (!number) return;
  const matches = (await allClaims(stateDir)).filter((claim) =>
    claim.repository.toLowerCase() === repository.toLowerCase() &&
    parseIssueRef(claim.issue).number === Number(number)
  );
  if (
    matches.length > 1 ||
    (matches.length && (matches[0].state !== "checkout" || matches[0].branch !== branch))
  ) {
    throw new Error("Standalone ownership needs reconciliation");
  }
  return matches[0];
}
