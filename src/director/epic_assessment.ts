/** Bind a coordinator's semantic design check to the current issue and design bytes. */
import { isAbsolute, join, relative, resolve } from "@std/path";
import { type DirectorIssue, issueKey, type IssueRef } from "./discovery.ts";
import { githubDiscovery } from "./discovery_github.ts";
import { DirectorRefusal } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import {
  type AssessmentProvenance,
  assessmentProvenance,
  knownAssessment,
  requireOwnedRun,
} from "./authority.ts";
import { type DirectorOptions, updateRun } from "./run.ts";

interface EpicAssessment {
  provenance: AssessmentProvenance;
  key: string;
  design: string;
  digest: string;
}

const TOOLS = "WebJamApps/web-jam-tools";
const PUBLISHED = /^(?:skills\/[a-z0-9-]+\/design|publications\/[a-z0-9-]+-\d+\.\d+\.\d+)\.md$/;

/** Every way an issue can name this design. A published one also has a home path and a GitHub link. */
async function designNames(home: string, design: string, actual: string): Promise<string[]> {
  const tools = await Deno.realPath(join(home, TOOLS)).catch(() => undefined);
  const published = tools && relative(tools, actual);
  if (published && PUBLISHED.test(published)) {
    return [design, `~/${TOOLS}/${published}`, `https://github.com/${TOOLS}/blob/dev/${published}`];
  }
  const root = await Deno.realPath(resolve(home, "Dropbox", "web-jam-llms")).catch(() => undefined);
  const inside = root && relative(root, actual);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    throw new DirectorRefusal("unreadable", "The design is outside the design root");
  }
  return [design];
}

async function fingerprint(
  runId: string,
  provenance: AssessmentProvenance,
  issue: DirectorIssue,
  design: string,
  options: DirectorOptions,
): Promise<string> {
  const home = options.env?.("HOME") ?? Deno.env.get("HOME");
  const unnamed = "The issue must name the linked design path";
  if (!home || !isAbsolute(design)) throw new DirectorRefusal("unreadable", unnamed);
  const actual = await Deno.realPath(design);
  const names = await designNames(home, design, actual);
  if (!names.some((name) => issue.body.includes(name))) {
    throw new DirectorRefusal("unreadable", unnamed);
  }
  const stat = await Deno.stat(actual);
  if (!stat.isFile || stat.size > 8 * 1024 * 1024) {
    throw new DirectorRefusal("unreadable", "The design is not a bounded regular file");
  }
  const content = await Deno.readTextFile(actual);
  return await invocationDigest(JSON.stringify({ runId, provenance, issue, design, content }));
}

/** Read the live issue and design before the coordinator evaluates their agreement. */
export async function challengeEpic(
  runId: string,
  ref: IssueRef,
  design: string,
  options: DirectorOptions = {},
  read = githubDiscovery().issue,
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  const provenance = assessmentProvenance(record);
  const issue = await read(ref);
  if (!issue.epic || issueKey(issue.ref) !== issueKey(ref)) {
    throw new DirectorRefusal("conflict", "The target is not the requested Epic");
  }
  return {
    runId,
    sessionId: identity.sessionId,
    provenance,
    issue,
    design,
    digest: await fingerprint(runId, provenance, issue, design, options),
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
    provenance: challenge.provenance,
    key: issueKey(ref),
    design,
    digest,
  };
  await updateRun(
    runId,
    (record) => {
      const current = Array.isArray(record.epicAssessments) ? record.epicAssessments : [];
      return {
        ...record,
        epicAssessments: [
          ...current.filter((item: EpicAssessment) => item.key !== assessment.key),
          assessment,
        ],
      };
    },
    options,
    challenge.provenance,
  );
}

export async function epicAgrees(
  runId: string,
  issue: DirectorIssue,
  options: DirectorOptions = {},
): Promise<boolean> {
  const { record } = await requireOwnedRun(runId, options);
  if (!Array.isArray(record.epicAssessments)) return false;
  const matches = record.epicAssessments.filter((item: EpicAssessment) =>
    item && knownAssessment(record, item.provenance) && item.key === issueKey(issue.ref)
  ) as EpicAssessment[];
  if (matches.length !== 1 || typeof matches[0].design !== "string") return false;
  try {
    return matches[0].digest ===
      await fingerprint(runId, matches[0].provenance, issue, matches[0].design, options);
  } catch {
    return false;
  }
}
