/**
 * src/director/draft_author.ts — whether the author of a standalone draft released it to Director
 * ("Handing over a standalone draft" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * The author's session can go on to other work, so nothing here depends on it being quiet.
 */
import { join } from "@std/path";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { matchesClaudeModel } from "../../scripts/running-model.ts";
import { codexAuthor, readCodexSessionWithMeta } from "../shared/codex_running_model.ts";
import { claudeCommands, readClaudeRecord } from "./claude_session.ts";
import {
  codexCommands,
  DraftHold,
  pushedBy,
  releasedBy,
  type SessionCommand,
} from "./draft_publication.ts";
import { invocationDigest } from "./invocation.ts";
import { worktreeFingerprint } from "./progress.ts";
import type { PullRequest } from "./pull_requests.ts";
import { type CoordinatorTool, isActive } from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import { listRuns } from "./store.ts";

export interface DraftAuthorProof {
  author: string;
  head: string;
  /** Missing when Josh handed the draft over, which needs no checkout. */
  checkout?: string;
  digest: string;
  handover?: import("./draft_handover.ts").DraftHandover;
}

export const readEnv = (options: DirectorOptions) =>
  options.env ?? ((name: string) => Deno.env.get(name));

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    cwd,
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 8 * 1024 * 1024) {
    throw new DraftHold("Git cannot read its checkout");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
}

/** An open draft whose branch is in the same repository. */
export function isOwnDraft(pr: PullRequest): boolean {
  return pr.draft === true && pr.state === "open" && /^[a-f0-9]{40}$/.test(pr.head) &&
    Boolean(pr.headBranch) && pr.headRepository?.toLowerCase() === pr.repository.toLowerCase();
}

/** Refuse a checkout whose origin is not this pull request's repository. */
export async function checkOrigin(path: string, pr: PullRequest): Promise<void> {
  const repo = pr.repository.toLowerCase();
  // Git can push to another address than the one it fetches from.
  const origins = (await Promise.all(
    [[], ["--push", "--all"]].map((kind) => git(path, "remote", "get-url", ...kind, "origin")),
  )).join("").trimEnd().split("\n").map((url) => url.replace(/\.git$/i, "").toLowerCase());
  if (
    origins.some((url) => url !== "https://github.com/" + repo && url !== "git@github.com:" + repo)
  ) {
    throw new DraftHold("its checkout belongs to another repository");
  }
}

/** The draft's one registered checkout, which must hold exactly the published commit. */
export async function cleanCheckout(pr: PullRequest, home: string): Promise<string> {
  const root = join(home, "WebJamApps", pr.repository.split("/")[1]);
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
  const branch = "refs/heads/" + pr.headBranch;
  const matches = listing.split("\0\0").filter(Boolean).map((row) => row.split("\0"))
    .filter((row) => row.includes("branch " + branch));
  if (
    !listing.endsWith("\0\0") || matches.length !== 1 ||
    !matches[0][0].startsWith("worktree ") || !matches[0].includes("HEAD " + pr.head)
  ) {
    throw new DraftHold("it needs one registered checkout at the published commit");
  }
  const path = matches[0][0].slice("worktree ".length);
  await checkOrigin(path, pr);
  if (
    path === root || await Deno.realPath(path) !== path ||
    (await git(path, "rev-parse", "--show-toplevel")).trimEnd() !== path ||
    (await git(path, "symbolic-ref", "HEAD")).trimEnd() !== branch ||
    (await git(path, "rev-parse", "HEAD")).trimEnd() !== pr.head ||
    await git(path, "status", "--porcelain=v1", "-z", "--untracked-files=all") !== ""
  ) {
    throw new DraftHold("its checkout changed or holds unpublished work");
  }
  return path;
}

/** The line that a release prints and saves. `nonce` ties the two together. */
export const releaseLine = (pr: PullRequest, nonce: string): string =>
  `Director handoff https://github.com/${pr.repository}/pull/${pr.number} ${pr.headBranch} ${pr.head} ${nonce}`;

/** Where the checkout keeps its own Git records, and so its releases. */
export const receiptDirectory = async (checkout: string): Promise<string> =>
  (await git(checkout, "rev-parse", "--absolute-git-dir")).trimEnd();

async function readReceipt(checkout: string, pr: PullRequest) {
  const directory = await receiptDirectory(checkout);
  const path = join(directory, "director-draft-" + pr.head);
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    throw new DraftHold("its author has not released this commit");
  }
  if (
    !info.isFile || info.uid === null || info.uid !== (await Deno.stat(directory)).uid ||
    info.mode === null ||
    (info.mode & 0o777) !== 0o600 || info.size > 4096 || info.nlink !== 1
  ) {
    throw new DraftHold("the saved release is not private");
  }
  const [session, marker, end, ...extra] = (await Deno.readTextFile(path)).split("\n");
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session) ||
    marker !== releaseLine(pr, /[a-zA-Z0-9]{16}$/.exec(marker ?? "")?.[0] ?? "") ||
    end !== "" || extra.length
  ) throw new DraftHold("the saved release does not match this draft");
  return { session, marker };
}

/** When Git last pushed this commit to the branch, in whole seconds. */
async function pushTime(pr: PullRequest, checkout: string): Promise<number> {
  const history = await git(
    checkout,
    "log",
    "--walk-reflogs",
    "--no-color",
    "--date=unix",
    "--format=%H%x00%gd%x00%gs",
    `refs/remotes/origin/${pr.headBranch}`,
    "--",
  ).catch(() => "");
  const entry = history.split("\n").map((line) => line.split("\0"))
    .find(([commit]) => commit === pr.head);
  const time = /@\{(\d+)\}$/.exec(entry?.[1] ?? "")?.[1];
  if (!time || entry?.[2] !== "update by push") {
    throw new DraftHold("Git has no record of when this commit was pushed from this computer");
  }
  return Number(time);
}

/** Which tool a signed author used, or undefined for one that cannot release a draft. */
export function authorTool(author: string): CoordinatorTool | undefined {
  if (author.startsWith("Codex — ")) return "codex";
  return author.startsWith("Claude Code — ") ? "claude-code" : undefined;
}

/** Whether a recorded model is the one that a signature names. */
export async function signedBy(
  author: string,
  model: string,
  options: DirectorOptions,
): Promise<boolean> {
  if (authorTool(author) === "codex") {
    return await codexAuthor(model, options).catch(() => undefined) === author;
  }
  const name = author.slice("Claude Code — ".length);
  return matchesClaudeModel(model, name.startsWith("Claude ") ? name : `Claude ${name}`);
}

async function checkModel(
  author: string,
  command: SessionCommand,
  did: "pushed" | "released",
  options: DirectorOptions,
): Promise<void> {
  if (!command.model) {
    throw new DraftHold(`the session record does not show which model ${did} this commit`);
  }
  if (!await signedBy(author, command.model, options)) {
    throw new DraftHold(`a different model from ${author} ${did} this commit`);
  }
}

async function sessionCommands(
  tool: CoordinatorTool,
  session: string,
  options: DirectorOptions,
): Promise<SessionCommand[]> {
  const env = readEnv(options);
  if (tool === "claude-code") {
    const record = await readClaudeRecord(session, env).catch(() => {
      throw new DraftHold("the author's Claude Code session record is missing or unreadable");
    });
    const commands = claudeCommands(record);
    if (commands.some((command) => !command.cli)) {
      throw new DraftHold("the author's session did not run in Josh's terminal");
    }
    return commands;
  }
  const { text, sessionMeta } = await readCodexSessionWithMeta({
    env: (name) => name === "CODEX_THREAD_ID" ? session : env(name),
  }).catch(() => {
    throw new DraftHold("the author's Codex session record is missing or unreadable");
  });
  if (!isHumanStartedCodexMeta(sessionMeta)) {
    throw new DraftHold("its author is a helper or unattended session, not one that Josh started");
  }
  return codexCommands(text, session);
}

/** Check that this session, on the signed model, published the draft's commit from its checkout. */
export async function checkPublisher(
  pr: PullRequest,
  author: string,
  session: string,
  checkout: string,
  options: DirectorOptions,
): Promise<{ commands: SessionCommand[]; publication: string }> {
  const tool = authorTool(author);
  if (!tool) throw new DraftHold(`${author} cannot release a draft; only Josh can hand it over`);
  for (const item of await listRuns(options)) {
    if (!("record" in item)) throw new DraftHold("a saved Director run cannot be read");
    if (
      item.record.assignments.some((a) =>
        a.worker.sessionRef === session ||
        (isActive(a) && (a.worktree === checkout || a.prAction?.worktree === checkout))
      )
    ) throw new DraftHold("Director assigned this author, or is using its checkout");
  }
  const commands = await sessionCommands(tool, session, options);
  const pushedAt = await pushTime(pr, checkout);
  const push = pushedBy(commands, pushedAt, checkout, readEnv(options)("HOME") ?? "", {
    repository: pr.repository,
    branch: pr.headBranch!,
    head: pr.head,
  });
  await checkModel(author, push, "pushed", options);
  return { commands, publication: `${session} ${push.id} ${pushedAt}` };
}

export async function verifyDraftAuthor(
  pr: PullRequest,
  author: string,
  options: DirectorOptions,
): Promise<DraftAuthorProof> {
  const home = readEnv(options)("HOME");
  if (!home || !isOwnDraft(pr)) throw new DraftHold("it is not an open draft in this repository");
  if (!authorTool(author)) {
    throw new DraftHold(`${author} cannot release a draft; only Josh can hand it over`);
  }
  const checkout = await cleanCheckout(pr, home);
  const { session, marker } = await readReceipt(checkout, pr);
  const { commands, publication } = await checkPublisher(pr, author, session, checkout, options);
  await checkModel(author, releasedBy(commands, marker, home), "released", options);
  const fingerprint = await worktreeFingerprint(checkout);
  if (
    await cleanCheckout(pr, home) !== checkout ||
    (await readReceipt(checkout, pr)).marker !== marker
  ) throw new DraftHold("its checkout or release changed during the check");
  return {
    author,
    head: pr.head,
    checkout,
    digest: await invocationDigest(
      JSON.stringify([
        pr.repository,
        pr.number,
        pr.headBranch,
        pr.head,
        author,
        checkout,
        fingerprint,
        publication,
      ]),
    ),
  };
}
