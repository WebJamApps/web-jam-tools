/** Execute only a verified Director repair; the standalone push flow remains separate. */
import { resolve } from "@std/path";
import { readHumanMessages } from "./human_messages.ts";
import { verifyCoordinator } from "./identity.ts";
import { carriesReviewHeading, runFormGuards } from "../../scripts/gh-write/guard.ts";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";
import { parseDirectorPushArgs, repairTargetFromArgs } from "./repair_args.ts";
import { guardedDirectorPush, type RepairPushSnapshot } from "./repair_gate.ts";
import {
  assertForceImperativeUnused,
  consumeForceImperative,
  type HumanImperative,
  latestForceImperative,
} from "./repair_imperative.ts";
import { invocationDigest } from "./invocation.ts";
import { repairSnapshot } from "./repair_snapshot.ts";
import { listRuns, runPaths, type StoreOptions, withFileLock } from "./store.ts";

export interface DirectorPushDeps {
  snapshot?: typeof repairSnapshot;
  humanRequest?: (snapshot: RepairPushSnapshot) => Promise<HumanImperative>;
  consume?: (imperative: HumanImperative) => Promise<void>;
  isTerminal?: () => boolean;
  confirm?: (message: string) => boolean;
  push?: (args: string[], cwd: string) => Promise<number>;
  post?: (repo: string, number: number, path: string) => Promise<number>;
  store?: StoreOptions;
}

async function directRequest(snapshot: RepairPushSnapshot): Promise<HumanImperative> {
  const coordinator = await verifyCoordinator();
  if (coordinator.sessionId !== snapshot.coordinatorSession) {
    throw new Error("The human request belongs to another session");
  }
  const runs = await listRuns();
  if (runs.some((run) => !("record" in run))) throw new Error("Director ownership is unreadable");
  const repairs = runs.flatMap((run) =>
    "record" in run
      ? run.record.assignments.filter((a) =>
        ["intended", "dispatched", "uncertain", "identity-mismatch"].includes(a.status) &&
        a.skill === "fix-pr"
      ).map((assignment) => ({ runId: run.runId, assignment }))
      : []
  );
  const other = repairs.filter(({ runId, assignment }) =>
    runId !== snapshot.runId ||
    assignment.key.toLowerCase() !== snapshot.assignmentKey.toLowerCase()
  );
  const unknown = other.some(({ assignment }) => !assignment.pullRequest);
  const shortRepo = snapshot.repository.split("/")[1].toLowerCase();
  const messages = await readHumanMessages(coordinator);
  const event = latestForceImperative(messages, coordinator.sessionId, {
    repository: snapshot.repository,
    number: snapshot.pullRequest,
    branch: snapshot.targetBranch,
    uniquePrNumber: !unknown &&
      !other.some(({ assignment }) => assignment.pullRequest?.number === snapshot.pullRequest),
    uniqueShortRepository: !unknown &&
      !other.some(({ assignment }) =>
        assignment.repository.toLowerCase() !== snapshot.repository.toLowerCase() &&
        assignment.repository.split("/")[1].toLowerCase() === shortRepo &&
        assignment.pullRequest?.number === snapshot.pullRequest
      ),
    uniqueBranch: other.length === 0,
  });
  return event;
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
    return await withFileLock(runPaths(request.runId, deps.store).lock, async () => {
      const initial = await (deps.snapshot ?? repairSnapshot)(request);
      const capture = async () => {
        const current = await (deps.snapshot ?? repairSnapshot)(request);
        if (JSON.stringify(current) !== JSON.stringify(initial)) {
          throw new Error("The repair evidence changed; recheck before pushing");
        }
        return current;
      };
      const body = await Deno.readTextFile(request.fixComment);
      if (initial.commentDigest && initial.commentDigest !== await invocationDigest(body)) {
        throw new Error("The signed comment changed after verification");
      }
      validComment(body, initial.workerAuthor);
      const temp = await Deno.makeTempFile({ prefix: "director-fix-comment-" });
      try {
        await Deno.chmod(temp, 0o600);
        await Deno.writeTextFile(temp, body);
        const code = await guardedDirectorPush(prepared, parsed.forceWithLease, {
          snapshot: capture,
          humanRequest: async () => {
            const event = await (deps.humanRequest ?? directRequest)(initial);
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
          push: (gitArgs) => (deps.push ?? spawnPush)(gitArgs, parsed.selector.repoDir),
        });
        if (code !== 0) return code;
        let posted = 1;
        try {
          posted = await (deps.post ?? post)(initial.repository, initial.pullRequest, temp);
        } catch { /* Push already succeeded. */ }
        if (posted !== 0) {
          console.error(
            "Push succeeded, but the fix comment failed; retry posting it without pushing again.",
          );
          return 1;
        }
        return 0;
      } finally {
        await Deno.remove(temp).catch(() => {});
      }
    }, deps.store);
  } catch (error) {
    console.error(
      `Refused (Director repair): ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}
