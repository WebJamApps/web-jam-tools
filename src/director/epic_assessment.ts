/** Bind a coordinator's semantic design check to the current issue and design bytes. */
import { isAbsolute, relative, resolve } from "@std/path";
import { type DirectorIssue, issueKey, type IssueRef } from "./discovery.ts";
import { githubDiscovery } from "./discovery_github.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { readRun } from "./store.ts";

interface EpicAssessment {
  sessionId: string;
  key: string;
  design: string;
  digest: string;
}

async function owner(runId: string, options: DirectorOptions) {
  const identity = await verifyCoordinator(options);
  const call = await (options.readInvocation ?? readDirectorInvocation)(identity, options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.coordinator.sessionId !== identity.sessionId ||
    saved.record.coordinator.invocation?.messageId !== call.messageId ||
    saved.record.coordinator.invocation.timestamp !== call.timestamp ||
    saved.record.coordinator.invocation.digest !== call.digest
  ) {
    throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  }
  return identity;
}

async function fingerprint(
  runId: string,
  sessionId: string,
  issue: DirectorIssue,
  design: string,
  options: DirectorOptions,
): Promise<string> {
  const home = options.env?.("HOME") ?? Deno.env.get("HOME");
  if (!home || !isAbsolute(design) || !issue.body.includes(design)) {
    throw new DirectorRefusal("unreadable", "The issue must name the linked design path");
  }
  const root = await Deno.realPath(resolve(home, "Dropbox", "web-jam-llms"));
  const actual = await Deno.realPath(design);
  const inside = relative(root, actual);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    throw new DirectorRefusal("unreadable", "The design is outside the design root");
  }
  const stat = await Deno.stat(actual);
  if (!stat.isFile || stat.size > 8 * 1024 * 1024) {
    throw new DirectorRefusal("unreadable", "The design is not a bounded regular file");
  }
  const content = await Deno.readTextFile(actual);
  return await invocationDigest(JSON.stringify({ runId, sessionId, issue, design, content }));
}

/** Read the live issue and design before the coordinator evaluates their agreement. */
export async function challengeEpic(
  runId: string,
  ref: IssueRef,
  design: string,
  options: DirectorOptions = {},
  read = githubDiscovery().issue,
) {
  const identity = await owner(runId, options);
  const issue = await read(ref);
  if (!issue.epic || issueKey(issue.ref) !== issueKey(ref)) {
    throw new DirectorRefusal("conflict", "The target is not the requested Epic");
  }
  return {
    runId,
    sessionId: identity.sessionId,
    issue,
    design,
    digest: await fingerprint(runId, identity.sessionId, issue, design, options),
  };
}

/** Record only a positive judgment against the exact challenge, re-reading both inputs. */
export async function attestEpic(
  runId: string,
  ref: IssueRef,
  design: string,
  digest: string,
  agrees: boolean,
  options: DirectorOptions = {},
  read = githubDiscovery().issue,
): Promise<void> {
  if (agrees !== true || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DirectorRefusal("conflict", "A positive design judgment and challenge are required");
  }
  const challenge = await challengeEpic(runId, ref, design, options, read);
  if (challenge.digest !== digest) throw new DirectorRefusal("conflict", "The challenge changed");
  const assessment: EpicAssessment = {
    sessionId: challenge.sessionId,
    key: issueKey(ref),
    design,
    digest,
  };
  await updateRun(runId, (record) => {
    const current = Array.isArray(record.epicAssessments) ? record.epicAssessments : [];
    return {
      ...record,
      epicAssessments: [
        ...current.filter((item: EpicAssessment) => item.key !== assessment.key),
        assessment,
      ],
    };
  }, options);
}

export async function epicAgrees(
  runId: string,
  issue: DirectorIssue,
  options: DirectorOptions = {},
): Promise<boolean> {
  const identity = await owner(runId, options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || !Array.isArray(saved.record.epicAssessments)) return false;
  const matches = saved.record.epicAssessments.filter((item: EpicAssessment) =>
    item && item.sessionId === identity.sessionId && item.key === issueKey(issue.ref)
  ) as EpicAssessment[];
  if (matches.length !== 1 || typeof matches[0].design !== "string") return false;
  try {
    return matches[0].digest ===
      await fingerprint(runId, identity.sessionId, issue, matches[0].design, options);
  } catch {
    return false;
  }
}
