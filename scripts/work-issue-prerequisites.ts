/** Read and assess a prerequisite graph; this command does not authorize setup. */
import { runGh } from "../src/backlog-groom/github.ts";
import { issueKey, parseIssueRef } from "../src/director/discovery.ts";
import { resolveRunningModel } from "./running-model.ts";
import { isAgySession } from "../src/shared/codex_running_model.ts";
import { findCredentialLiteral } from "../hooks/lib/detect_credential_literal.ts";
import { type PrerequisiteJudgment } from "../src/work-issue/assessment.ts";
import { saveAssessment } from "../src/work-issue/assessment_store.ts";
import { prerequisiteFingerprint, readPrerequisites } from "../src/work-issue/prerequisite.ts";
import { githubPrerequisites } from "../src/work-issue/prerequisite_github.ts";

/** Resolve session and model from recorded surface evidence, never from a command argument. */
export async function currentAssessmentSession(): Promise<string> {
  const surfaces = [
    ["codex", Deno.env.get("CODEX_THREAD_ID")],
    ["claude", Deno.env.get("CLAUDE_CODE_SESSION_ID")],
    ["agy", Deno.env.get("AGY_CONVERSATION_ID")],
  ].filter((item) => item[1]);
  if (surfaces.length !== 1) throw new Error("One recorded session is required");
  if (surfaces[0][0] !== "agy" && isAgySession()) {
    throw new Error("Multiple surfaces claim the session");
  }
  const model = await resolveRunningModel();
  return `${surfaces[0][0]}:${surfaces[0][1]}:${model}`;
}

async function readInput(): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Deno.stdin.readable) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("Assessment input is too large");
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/** Confirm that the exact file exists at the selected repository commit without printing content. */
export async function githubSourceExists(
  repository: string,
  commit: string,
  path: string,
): Promise<boolean> {
  issueKey({ repo: repository, number: 1 });
  if (
    !/^[0-9a-f]{40}$/.test(commit) || !path || path.startsWith("/") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) return false;
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const result = await runGh([
    "api",
    `repos/${repository}/contents/${encoded}?ref=${commit}`,
    "--method",
    "GET",
  ]);
  if (result.code !== 0) return false;
  try {
    const row: unknown = JSON.parse(result.stdout);
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const file = row as Record<string, unknown>;
    return file.type === "file" && file.path === path && !("target" in file) &&
      typeof file.sha === "string" && /^[0-9a-f]{40}$/.test(file.sha);
  } catch {
    return false;
  }
}

export async function main(args: string[]): Promise<void> {
  if (args.length !== 3 || !["inspect", "assess"].includes(args[0])) {
    throw new Error(
      "Usage: work-issue-prerequisites inspect|assess owner/repo#issue target-owner/repo",
    );
  }
  const [action, rawRef, repository] = args;
  const ref = parseIssueRef(rawRef);
  issueKey({ repo: repository, number: 1 });
  const session = await currentAssessmentSession();
  const evidence = await readPrerequisites(githubPrerequisites(), ref, repository);
  if (action === "inspect") {
    const text = JSON.stringify({ evidence, fingerprint: await prerequisiteFingerprint(evidence) });
    if (findCredentialLiteral(text, { strict: true })) {
      throw new Error("Evidence contains credential-shaped data; inspect it privately");
    }
    console.log(text);
    return;
  }
  const home = Deno.env.get("HOME");
  if (!home) throw new Error("Home directory unavailable");
  const judgment = await readInput() as PrerequisiteJudgment;
  const id = await saveAssessment(
    home,
    session,
    evidence,
    judgment,
    (commit, path) => githubSourceExists(repository, commit, path),
  );
  console.log(id);
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Prerequisite assessment failed");
    Deno.exit(1);
  }
}
