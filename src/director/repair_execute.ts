/** Execute only a verified Director repair; the standalone push flow remains separate. */
import { join, resolve } from "@std/path";
import { readHumanMessages } from "./human_messages.ts";
import { verifyCoordinator } from "./identity.ts";
import { carriesReviewHeading, runFormGuards } from "../../scripts/gh-write/guard.ts";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";
import { parseDirectorPushArgs, repairTargetFromArgs } from "./repair_args.ts";
import { guardedDirectorPush, type RepairPushSnapshot } from "./repair_gate.ts";
import {
  assertForceImperativeUnused,
  consumeForceImperative,
  forceTargetForRepair,
  type HumanImperative,
  latestForceImperative,
} from "./repair_imperative.ts";
import { invocationDigest } from "./invocation.ts";
import { repairPushLanded, repairSnapshot, type SnapshotDeps } from "./repair_snapshot.ts";
import { listRuns, runPaths, type StoreOptions, withFileLock } from "./store.ts";
import { assertReplyMatchesRepair } from "./repair_question.ts";
import { verifyDirectorRepair } from "./repair_context.ts";

export interface DirectorPushDeps {
  snapshot?: typeof repairSnapshot;
  humanRequest?: (snapshot: RepairPushSnapshot) => Promise<HumanImperative>;
  consume?: (imperative: HumanImperative) => Promise<void>;
  isTerminal?: () => boolean;
  confirm?: (message: string) => boolean;
  push?: (args: string[], cwd: string) => Promise<number>;
  post?: (repo: string, number: number, path: string) => Promise<number>;
  store?: StoreOptions;
  /** Optional snapshot/context overrides for isolated fixtures; never exposed via CLI flags. */
  context?: Omit<SnapshotDeps, "allowOpenQuestionId">;
  readback?: typeof repairPushLanded;
}

interface PushReceipt {
  request: string;
  commentDigest: string;
  snapshot: Pick<
    RepairPushSnapshot,
    | "runId"
    | "coordinatorSession"
    | "coordinatorGeneration"
    | "assignmentKey"
    | "handoffId"
    | "workerSession"
    | "workerAuthor"
    | "repository"
    | "pullRequest"
    | "targetBranch"
    | "localCommit"
    | "remoteCommit"
    | "baseCommit"
  >;
  status: "pending" | "posting" | "complete";
}

async function saveReceipt(path: string, receipt: PushReceipt): Promise<void> {
  const temp = await Deno.makeTempFile({ dir: resolve(path, ".."), prefix: ".repair-receipt-" });
  try {
    await Deno.chmod(temp, 0o600);
    const file = await Deno.open(temp, { write: true, truncate: true });
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(receipt));
      let written = 0;
      while (written < bytes.length) written += await file.write(bytes.subarray(written));
      await file.sync();
    } finally {
      file.close();
    }
    await Deno.rename(temp, path);
    const dir = await Deno.open(resolve(path, ".."), { read: true });
    try {
      await dir.sync();
    } finally {
      dir.close();
    }
  } finally {
    await Deno.remove(temp).catch(() => {});
  }
}

async function directRequest(
  snapshot: RepairPushSnapshot,
  store?: StoreOptions,
  context?: Omit<SnapshotDeps, "allowOpenQuestionId">,
): Promise<HumanImperative> {
  const coordinator = await verifyCoordinator(context);
  if (coordinator.sessionId !== snapshot.coordinatorSession) {
    throw new Error("The human request belongs to another session");
  }
  const runs = await listRuns(store);
  if (runs.some((run) => !("record" in run))) throw new Error("Director ownership is unreadable");
  const records = runs.flatMap((run) => "record" in run ? [run.record] : []);
  const messages = await readHumanMessages(coordinator, {
    env: context?.env,
    readCodex: context?.readSession,
    readConversation: context?.readConversation,
  });
  const imperative = latestForceImperative(
    messages,
    coordinator.sessionId,
    forceTargetForRepair(records, snapshot),
  );
  assertReplyMatchesRepair(records, snapshot, imperative);
  return imperative;
}

function validComment(body: string, author: string): void {
  const lines = body.trim().split(/\r?\n/);
  if (
    lines.at(-1) !== `🤖 Fixed by ${author}` ||
    lines.filter((line) => /^\s*🤖 Fixed by\b/u.test(line)).length !== 1 ||
    !lines.slice(0, -1).join("\n").trim()
  ) {
    throw new Error(
      "The fix comment must end with the verified worker's single Fixed by signature",
    );
  }
  const form = runFormGuards(body, { requireReviewerLine: carriesReviewHeading(body) });
  if (!form.ok) throw new Error(form.error);
  if (findCredentialLiteral(body, { strict: true })) {
    throw new Error("The fix comment contains credential-shaped data");
  }
}

async function spawnPush(args: string[], cwd: string): Promise<number> {
  return (await new Deno.Command("git", { args, cwd, stdout: "inherit", stderr: "inherit" }).spawn()
    .status).code;
}
async function post(repo: string, number: number, path: string): Promise<number> {
  return (await new Deno.Command(Deno.execPath(), {
    args: [
      "task",
      "--config",
      new URL("../../deno.json", import.meta.url).pathname,
      "post-pr-comment",
      "--repo",
      repo,
      "--pr",
      String(number),
      "--body-file",
      path,
    ],
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status).code;
}

/** All dependencies are injectable only for isolated tests, never through command flags. */
export async function runDirectorRepairPush(
  args: string[],
  cwd: string | undefined,
  deps: DirectorPushDeps = {},
): Promise<number> {
  try {
    const parsed = parseDirectorPushArgs(args, cwd);
    const target = repairTargetFromArgs(parsed.selector);
    const prepared = {
      localCommit: parsed.localCommit,
      remoteCommit: parsed.remoteCommit,
      baseCommit: parsed.baseCommit,
    };
    const request = {
      runId: parsed.selector.runId,
      target,
      repoDir: parsed.selector.repoDir,
      checksFile: resolve(parsed.selector.repoDir, parsed.checksFile),
      fixComment: resolve(parsed.selector.repoDir, parsed.fixComment),
      prepared,
    };
    const snapshotDeps: SnapshotDeps = { ...deps.store, ...deps.context };
    const readSnapshot = () =>
      deps.snapshot ? deps.snapshot(request) : repairSnapshot(request, snapshotDeps);
    return await withFileLock(runPaths(request.runId, deps.store).lock, async () => {
      const receiptKey = await invocationDigest(JSON.stringify({ target, prepared }));
      const receiptPath = join(
        runPaths(request.runId, deps.store).dir,
        `personal-push-${receiptKey}.json`,
      );
      const requestKey = JSON.stringify({
        target,
        prepared,
        forceWithLease: parsed.forceWithLease,
      });
      const body = await Deno.readTextFile(request.fixComment);
      const commentDigest = await invocationDigest(body);
      let receipt: PushReceipt | undefined;
      try {
        receipt = JSON.parse(await Deno.readTextFile(receiptPath)) as PushReceipt;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw new Error("The push receipt is unreadable");
        }
      }
      const finish = async (saved: PushReceipt): Promise<number> => {
        if (
          saved.request !== requestKey || saved.commentDigest !== commentDigest ||
          !["pending", "posting", "complete"].includes(saved.status) || !saved.snapshot ||
          saved.snapshot.runId !== request.runId || saved.snapshot.handoffId !== target.handoffId ||
          saved.snapshot.repository.toLowerCase() !== target.repository.toLowerCase() ||
          saved.snapshot.pullRequest !== target.pullRequest ||
          saved.snapshot.localCommit !== prepared.localCommit ||
          saved.snapshot.remoteCommit !== prepared.remoteCommit ||
          saved.snapshot.baseCommit !== prepared.baseCommit
        ) {
          throw new Error("The saved push receipt does not match this repair");
        }
        validComment(body, saved.snapshot.workerAuthor);
        if (!deps.snapshot) {
          const current = await verifyDirectorRepair(request.runId, target, request.repoDir, {
            ...snapshotDeps,
            expectedGeneration: saved.snapshot.coordinatorGeneration,
            expectedWorkerSession: saved.snapshot.workerSession,
          });
          if (
            current.run.coordinator.sessionId !== saved.snapshot.coordinatorSession ||
            current.assignment.key !== saved.snapshot.assignmentKey ||
            current.workerAuthor !== saved.snapshot.workerAuthor
          ) {
            throw new Error("The saved push belongs to another coordinator");
          }
        }
        if (
          !await (deps.readback ?? repairPushLanded)(
            saved.snapshot,
            parsed.selector.repoDir,
            snapshotDeps,
          )
        ) {
          throw new Error(
            "The intended commit is not at both authoritative heads; do not repeat the push",
          );
        }
        if (saved.status === "complete") {
          throw new Error("This push and comment are already complete");
        }
        if (saved.status === "posting") {
          throw new Error(
            "The comment outcome is uncertain; verify the PR before posting it manually",
          );
        }
        const temp = await Deno.makeTempFile({ prefix: "director-fix-comment-" });
        try {
          await Deno.chmod(temp, 0o600);
          await Deno.writeTextFile(temp, body);
          saved.status = "posting";
          await saveReceipt(receiptPath, saved);
          const posted = await (deps.post ?? post)(
            saved.snapshot.repository,
            saved.snapshot.pullRequest,
            temp,
          );
          if (posted !== 0) {
            throw new Error("The comment failed; verify the PR before posting it manually");
          }
          saved.status = "complete";
          await saveReceipt(receiptPath, saved);
          return 0;
        } finally {
          await Deno.remove(temp).catch(() => {});
        }
      };
      if (receipt) return await finish(receipt);
      const initial = await readSnapshot();
      const capture = async () => {
        const current = await readSnapshot();
        if (JSON.stringify(current) !== JSON.stringify(initial)) {
          throw new Error("The repair evidence changed; recheck before pushing");
        }
        return current;
      };
      if (initial.commentDigest && initial.commentDigest !== await invocationDigest(body)) {
        throw new Error("The signed comment changed after verification");
      }
      validComment(body, initial.workerAuthor);
      await guardedDirectorPush(prepared, parsed.forceWithLease, {
        snapshot: capture,
        humanRequest: async () => {
          const event = deps.humanRequest
            ? await deps.humanRequest(initial)
            : await directRequest(initial, deps.store, deps.context);
          if (!deps.humanRequest) {
            await assertForceImperativeUnused(request.runId, event, deps.store);
          }
          return event;
        },
        consume: deps.consume ??
          ((event) =>
            consumeForceImperative(
              request.runId,
              event,
              `${initial.repository}#${initial.pullRequest} ${initial.targetBranch} ${initial.localCommit} ${initial.remoteCommit} ${initial.baseCommit}`,
              deps.store,
            )),
        isTerminal: deps.isTerminal ?? (() => Deno.stdin.isTerminal()),
        confirm: deps.confirm ?? globalThis.confirm,
        push: async (gitArgs) => {
          const {
            runId,
            coordinatorSession,
            coordinatorGeneration,
            assignmentKey,
            handoffId,
            workerSession,
            workerAuthor,
            repository,
            pullRequest,
            targetBranch,
            localCommit,
            remoteCommit,
            baseCommit,
          } = initial;
          receipt = {
            request: requestKey,
            commentDigest,
            snapshot: {
              runId,
              coordinatorSession,
              coordinatorGeneration,
              assignmentKey,
              handoffId,
              workerSession,
              workerAuthor,
              repository,
              pullRequest,
              targetBranch,
              localCommit,
              remoteCommit,
              baseCommit,
            },
            status: "pending",
          };
          await saveReceipt(receiptPath, receipt);
          try {
            return await (deps.push ?? spawnPush)(gitArgs, parsed.selector.repoDir);
          } catch {
            return 1;
          }
        },
      });
      if (!receipt) throw new Error("The push did not start");
      return await finish(receipt);
    }, deps.store);
  } catch (error) {
    console.error(
      `Refused (Director repair): ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}
