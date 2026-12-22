/** Evidence for a standalone Codex author's explicit handoff of a published draft. */
import { join } from "@std/path";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { readCodexIdentity, readCodexSession } from "../shared/codex_running_model.ts";
import { codexTurnEvidence } from "./codex_turn.ts";
import { invocationDigest } from "./invocation.ts";
import type { PullRequest } from "./pull_requests.ts";
import { isActive } from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import { listRuns } from "./store.ts";
import { worktreeFingerprint } from "./progress.ts";

export interface DraftAuthorProof {
  session: string;
  turn: string;
  checkout: string;
  digest: string;
}

async function git(cwd: string, ...args: string[]) {
  const result = await new Deno.Command("git", {
    cwd,
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 8 * 1024 * 1024) {
    throw new Error("Draft checkout evidence is unavailable");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
}

async function cleanCheckout(pr: PullRequest, home: string) {
  const root = join(home, "WebJamApps", pr.repository.split("/")[1]);
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
  const branch = "refs/heads/" + pr.headBranch;
  const matches = listing.split("\0\0").filter(Boolean).map((row) => row.split("\0"))
    .filter((row) => row.includes("branch " + branch));
  if (
    !listing.endsWith("\0\0") || matches.length !== 1 ||
    !matches[0][0].startsWith("worktree ") || !matches[0].includes("HEAD " + pr.head)
  ) {
    throw new Error("Draft needs one registered checkout at its published head");
  }
  const path = matches[0][0].slice("worktree ".length);
  const origin = (await git(path, "remote", "get-url", "origin")).trimEnd().replace(/\.git$/i, "")
    .toLowerCase();
  const repo = pr.repository.toLowerCase();
  if (origin !== "https://github.com/" + repo && origin !== "git@github.com:" + repo) {
    throw new Error("The author checkout belongs to another repository");
  }
  if (
    path === root || await Deno.realPath(path) !== path ||
    (await git(path, "rev-parse", "--show-toplevel")).trimEnd() !== path ||
    (await git(path, "symbolic-ref", "HEAD")).trimEnd() !== branch ||
    (await git(path, "rev-parse", "HEAD")).trimEnd() !== pr.head ||
    await git(path, "status", "--porcelain=v1", "-z", "--untracked-files=all") !== ""
  ) {
    throw new Error("Draft checkout changed or contains unpublished work");
  }
  return path;
}

async function readReceipt(checkout: string, pr: PullRequest) {
  const directory = (await git(checkout, "rev-parse", "--absolute-git-dir")).trimEnd();
  const path = join(directory, "director-draft-" + pr.head);
  const info = await Deno.lstat(path);
  if (
    !info.isFile || info.uid === null || info.uid !== (await Deno.stat(directory)).uid ||
    info.mode === null ||
    (info.mode & 0o777) !== 0o600 || info.size > 4096 || info.nlink !== 1
  ) {
    throw new Error("The standalone author receipt is not private");
  }
  const [session, marker, end, ...extra] = (await Deno.readTextFile(path)).split("\n");
  const prefix =
    `Director handoff https://github.com/${pr.repository}/pull/${pr.number} ${pr.headBranch} ${pr.head} `;
  if (
    !marker?.startsWith(prefix) || !/^[a-zA-Z0-9]{16}$/.test(marker.slice(prefix.length)) ||
    end !== "" || extra.length
  ) throw new Error("The receipt does not match the published draft");
  return { session, marker };
}

/** Match the script's fresh marker to one native tool result in the final turn. */
function publishedHere(text: string, marker: string, model: string) {
  let currentModel: unknown;
  const calls = new Set<string>();
  let publications = 0;
  for (const line of text.split("\n").filter(Boolean)) {
    const { type, payload } = JSON.parse(line);
    if (type === "event_msg" && payload?.type === "task_started") {
      calls.clear();
      publications = 0;
    }
    if (type === "turn_context") currentModel = payload.model;
    if (type !== "response_item" || typeof payload?.call_id !== "string") continue;
    if (
      payload.type === "custom_tool_call" && currentModel === model &&
      payload.name === "exec" && typeof payload.input === "string" &&
      payload.input.includes("create-draft-pr.sh") &&
      payload.input.includes("--director-handoff") &&
      !payload.input.includes(marker)
    ) calls.add(payload.call_id);
    if (
      payload.type === "custom_tool_call_output" && calls.delete(payload.call_id) &&
      Array.isArray(payload.output) && payload.output.some((part: { text?: string }) =>
        typeof part?.text === "string" && part.text.split(/\r?\n/).includes(marker)
      )
    ) {
      publications++;
    }
  }
  return publications === 1;
}

export async function verifyDraftAuthor(
  pr: PullRequest,
  author: string,
  options: DirectorOptions,
): Promise<DraftAuthorProof> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const home = env("HOME");
  if (
    !home || !pr.draft || pr.state !== "open" || !/^[a-f0-9]{40}$/.test(pr.head) ||
    !pr.headBranch || pr.headRepository?.toLowerCase() !== pr.repository.toLowerCase()
  ) {
    throw new Error("A same-repository open draft is required");
  }
  const checkout = await cleanCheckout(pr, home);
  const { session, marker } = await readReceipt(checkout, pr);
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session) ||
    session === env("CODEX_THREAD_ID")
  ) {
    throw new Error("A separate Codex author is required");
  }
  const worker = {
    ...options,
    env: (key: string) => key === "CODEX_THREAD_ID" ? session : env(key),
  };
  const before = await readCodexSession(worker);
  const identity = await readCodexIdentity(worker);
  const terminal = codexTurnEvidence(before.text);
  if (
    identity.threadId !== session || identity.author !== author ||
    !isHumanStartedCodexMeta(identity.sessionMeta) || terminal.status !== "finished" ||
    !terminal.turnId
  ) {
    throw new Error("The signed draft author has no verified finished standalone turn");
  }
  if (!publishedHere(before.text, marker, identity.model)) {
    throw new Error("The author session does not establish publication from this checkout");
  }
  const runs = await listRuns(options);
  for (const item of runs) {
    if (!("record" in item)) throw new Error("Draft ownership is unreadable");
    if (
      item.record.assignments.some((a) =>
        a.worker.sessionRef === session ||
        (isActive(a) && (a.worktree === checkout || a.prAction?.worktree === checkout))
      )
    ) throw new Error("A Director assignment owns this author or checkout");
  }
  const fingerprint = await worktreeFingerprint(checkout);
  if (
    (await readCodexSession(worker)).text !== before.text ||
    await cleanCheckout(pr, home) !== checkout ||
    (await readReceipt(checkout, pr)).marker !== marker
  ) throw new Error("Draft evidence changed");
  return {
    session,
    turn: terminal.turnId,
    checkout,
    digest: await invocationDigest(
      JSON.stringify([pr, author, fingerprint, await invocationDigest(before.text)]),
    ),
  };
}
