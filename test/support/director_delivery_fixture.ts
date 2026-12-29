/** Disposable December 24 replay with a real run store, two coordinators and no worker processes. */
import { verifyAndConsumeAgyPr } from "../../src/director/agy_pr_guard.ts";
import { launchPrHandoff, preparePrHandoff } from "../../src/director/pr_handoff.ts";
import { orderedQueueSource, reviewTarget } from "./ordered_queue_fixture.ts";
import { directorCommand } from "../../scripts/director.ts";
import { type Delivery, labelled } from "../../src/agent-message/record.ts";
import { boundary, transcript } from "../../src/agent-message/transcript.ts";
import { claimAssignment, startRun } from "../../src/director/run.ts";
import { readRun } from "../../src/director/store.ts";
import {
  approval,
  emptyHistory,
  iso,
  json,
  offer,
  sender,
  to,
} from "../fixtures/agent_messages.ts";
import { ClaudeSession } from "./claude_fixture.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  URGENT_SCOPE,
} from "./director_fixture.ts";

export const earlierIssue = (number: number) => ({
  repository: "WebJamApps/web-jam-tools",
  number,
  skill: "work-issue" as const,
  worker: {
    tool: "claude-code" as const,
    model: "claude-opus-5-6",
    effort: "high",
    ultracode: false,
  },
});

export async function replay(fx: DirectorFixture, tool: "codex" | "claude", prs = false) {
  let clock = approval - 20_000;
  const owner = { ...to, session: SESSION_A, tool };
  const history = emptyHistory(fx.root + "/home");
  const session = tool === "claude" ? new ClaudeSession(fx, SESSION_A) : null;
  const path = session?.path ?? fx.sessionPath(SESSION_A);
  const request = prs ? "prs web-jam-tools" : "work on the Director epic";
  const invoke = async (args: string, at: number) => {
    if (session) {
      await session.command(args, { timestamp: iso(at) });
      await session.call();
    } else await fx.invocation(SESSION_A, args, iso(at));
  };
  if (!session) await fx.session(SESSION_A, { at: new Date(clock - 3000) });
  if (prs || session) await invoke(request, clock - 2000);
  await fx.session(SESSION_B, { at: new Date(clock - 3000) });
  await fx.invocation(SESSION_B, "urgent issues web-jam-back", iso(clock - 2000));
  const director = {
    ...(session?.options() ?? fx.options(SESSION_A)),
    readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
    now: () => new Date(clock),
    allowanceMinimums: { codex: 0.10, "claude-code": 0.1, "agy-gemini": 0.1 },
    readAllowanceBalances: () =>
      Promise.resolve({ codex: [0.37], "claude-code": [1, 1], "agy-gemini": [1, 1] }),
  };
  const other = fx.options(SESSION_B, {
    now: director.now,
    allowanceMinimums: { codex: 0.54, "claude-code": 0.1 },
    readAllowanceBalances: () => Promise.resolve({ codex: [1], "claude-code": [1, 1] }),
  });
  const prior = await startRun(URGENT_SCOPE, other);
  await claimAssignment(prior.runId, earlierIssue(2353), other);
  const run = await startRun(
    prs ? { kind: "prs", repository: "WebJamApps/web-jam-tools", goal: "PRs" } : EPIC_SCOPE,
    director,
  );
  const read = async (id = run.runId) => {
    const saved = await readRun(id, director);
    if (!("record" in saved)) throw new Error("Missing replay");
    return saved.record;
  };
  const priorRecord = await read(prior.runId);
  const question = "1. Accept the existing Codex reservations for this run.";
  if (session) await session.reply([{ type: "text", text: question }], { timestamp: iso(clock) });
  else await fx.shown(SESSION_A, question, new Date(clock));
  const say = (text: string, time = offer) =>
    session
      ? session.row({
        type: "attachment",
        attachment: {
          type: "queued_command",
          prompt: text,
          commandMode: "prompt",
          origin: { kind: "human" },
        },
        timestamp: iso(time),
      })
      : fx.human(SESSION_A, text, iso(time));
  const deliver = async (body: string, text = labelled(sender, body), time = offer) => {
    const before = boundary(transcript(owner, Deno.readTextFileSync(path)));
    const ref = await say(text, time);
    const delivery: Delivery = {
      id: crypto.randomUUID(),
      from: sender,
      to: owner,
      typing: time - 21000,
      enter: time - 20000,
      outcome: "sent",
      text: labelled(sender, body),
      boundary: before,
      link: { ref, time },
    };
    Deno.writeTextFileSync(history, json(delivery), { append: true });
    return delivery;
  };
  const challenge = async () =>
    await directorCommand(["challenge-codex-override", run.runId], { director }) as {
      digest: string;
    };
  const attest = async (digest: string) =>
    await directorCommand(["attest-codex-override", run.runId], {
      director,
      assessmentInput: { digest, acceptExistingCodexReservations: true },
    });
  const authorize = async () => {
    await say("1", approval);
    await attest((await challenge()).digest);
    return (await read()).codexReservationOverride!;
  };
  clock = offer;
  return {
    director,
    run,
    read,
    priorRecord,
    challenge,
    attest,
    authorize,
    deliver,
    history,
    path,
    say,
    invoke,
    at: (time: number) => clock = time,
  };
}

/** Reserve one repair with a Codex review. Both simulated providers count starts only after consumption. */
export async function replayRepair(
  fx: DirectorFixture,
  owner: "claude" | "codex",
  provider: "agy" | "claude-code",
) {
  const f = await replay(fx, owner, true);
  const saved = await f.authorize();
  const { source, selection, behind, row } = orderedQueueSource();
  const worker = provider === "agy"
    ? { tool: provider, model: "gemini-4-neon-high", effort: "high" }
    : { tool: provider, model: "claude-sonnet-5-6", effort: "high", ultracode: false };
  behind.add(1);
  selection.set(1, {
    model: worker.model,
    skill: "fix-pr",
    action: "repair-base",
    reviewer: "Astra",
    reviewerTool: "codex",
  });
  const target = { ...reviewTarget(1), worker, skill: "fix-pr" as const };
  const { key, handoffId, prompt } = await preparePrHandoff(
    f.run.runId,
    target,
    source,
    f.director,
  );
  let starts = 0;
  const launch = (before?: () => Promise<void>) =>
    launchPrHandoff(f.run.runId, key, handoffId, prompt, source, {
      director: f.director,
      claudeBusy: async () => {
        await before?.();
        return false;
      },
      launchClaude: () => {
        starts++;
        return Promise.resolve({ turn: "unknown", evidence: {} });
      },
      launchAgy: async () => {
        await before?.();
        const ok = await verifyAndConsumeAgyPr(
          f.run.runId,
          key,
          handoffId,
          worker.model,
          prompt,
          target.worktree,
          {
            ...f.director,
            source: source.pullRequests,
            recordRefusal: true,
            realPath: (p: string) => Promise.resolve(p),
            fingerprint: source.checkout,
            clean: () => Promise.resolve(true),
            isolated: () => Promise.resolve(true),
            origin: () => Promise.resolve("https://github.com/WebJamApps/web-jam-tools.git"),
            head: () => Promise.resolve(row(1).head),
            readAgyProcesses: () => Promise.resolve([]),
          },
        );
        if (ok) starts++;
        return { turn: "unknown", evidence: { exitCode: ok ? 0 : 1 } };
      },
    });
  return { ...f, key, launch, starts: () => starts, saved };
}
