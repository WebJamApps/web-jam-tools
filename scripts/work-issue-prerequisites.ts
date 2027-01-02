/** Read, assess and prepare an issue using session-bound prerequisite evidence. */
import { runGh } from "../src/backlog-groom/github.ts";
import { issueKey, parseIssueRef } from "../src/director/discovery.ts";
import { resolveRunningModel } from "./running-model.ts";
import { isAgySession, readCodexIdentity } from "../src/shared/codex_running_model.ts";
import { exactReviewer } from "../src/director/launch_models.ts";
import { AGY_MODEL_FAMILIES } from "../hooks/lib/check_agy_model.ts";
import { findCredentialLiteral } from "../hooks/lib/detect_credential_literal.ts";
import { type PrerequisiteJudgment } from "../src/work-issue/assessment.ts";
import { saveAssessment } from "../src/work-issue/assessment_store.ts";
import { prerequisiteFingerprint, readPrerequisites } from "../src/work-issue/prerequisite.ts";
import { githubPrerequisites } from "../src/work-issue/prerequisite_github.ts";
import { setupAssessedIssue, type SetupIdentity } from "../src/work-issue/standalone_setup.ts";

/** Resolve session and model from recorded surface evidence, never from a command argument. */
export async function currentAssessmentIdentity(): Promise<SetupIdentity> {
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
  const surface = surfaces[0][0] as SetupIdentity["surface"];
  const author = surface === "codex"
    ? `Codex — ${model}`
    : surface === "agy"
    ? `agy — ${model}`
    : `Claude Code — ${model.replace(/^Claude /, "")}`;
  const script = new URL("./create-draft-pr.sh", import.meta.url).pathname;
  const labelResult = await new Deno.Command("bash", {
    args: [script, "--author-label", author],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  const label = new TextDecoder().decode(labelResult.stdout).trim();
  if (!labelResult.success || !label) throw new Error("The working model label is unavailable");
  let exact: string | undefined;
  if (surface === "codex") exact = (await readCodexIdentity()).model;
  else if (surface === "claude") {
    exact = /\d/.test(model)
      ? model.toLowerCase().replaceAll(" ", "-").replaceAll(".", "-")
      : exactReviewer(label);
  } else {
    const recorded = Deno.env.get("AGY_MODEL_NAME") ?? "";
    const families = AGY_MODEL_FAMILIES.filter((family) =>
      recorded.startsWith(family.slugStem + "-") || recorded.startsWith(family.displayStem + " (")
    );
    if (families.length === 1) exact = families[0].slugStem + "-high";
  }
  if (!exact) throw new Error("The exact working model is unavailable");
  return { session: `${surface}:${surfaces[0][1]}:${model}`, surface, author, label, model: exact };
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

async function checkExternal(ref: { repo: string; number: number }): Promise<void> {
  const [owner, shortRepo] = ref.repo.split("/");
  if (owner.toLowerCase() !== "webjamapps") throw new Error("Issue owner is unsupported");
  const shell = new URL("./handle-agy-tasks.sh", import.meta.url).pathname;
  const preflight = await new Deno.Command("bash", {
    args: [shell, "--setup-only", "--validate-only", `${shortRepo}#${ref.number}`],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (
    !preflight.success ||
    !new TextDecoder().decode(preflight.stdout).split("\n").includes("READ_ONLY_PREFLIGHT_OK")
  ) {
    throw new Error("The issue's external status could not be cleared by the existing guard");
  }
}

export async function main(args: string[]): Promise<void> {
  if (
    !(["inspect", "assess", "record-publication"].includes(args[0]) && args.length === 3) &&
    !(["setup", "reassess"].includes(args[0]) && (args.length === 5 || args.length === 7) &&
      args[3] === "--assessment-id" &&
      (args.length === 5 || (args[0] === "setup" && args[5] === "--author")))
  ) {
    throw new Error(
      "Usage: work-issue-prerequisites inspect|assess|record-publication owner/repo#issue target-owner/repo, or setup|reassess owner/repo#issue target-owner/repo --assessment-id ID",
    );
  }
  const [action, rawRef, repository] = args;
  const ref = parseIssueRef(rawRef);
  issueKey({ repo: repository, number: 1 });
  const identity = await currentAssessmentIdentity();
  if (action === "record-publication") {
    const { directorStateDir } = await import("../src/director/store.ts");
    const { readStandaloneClaim } = await import("../src/work-issue/claims.ts");
    const { recordDependentPublication } = await import("../src/work-issue/dependent_guard.ts");
    const claim = await readStandaloneClaim(directorStateDir(), ref);
    if (
      !claim?.path || !claim.branch || claim.session !== identity.session ||
      claim.worker !== identity.label || claim.repository.toLowerCase() !== repository.toLowerCase()
    ) throw new Error("The dependent checkout is not owned by this session");
    await recordDependentPublication(claim.path, claim.branch);
    console.log("Verified published child recorded.");
    return;
  }
  if (action === "reassess") {
    const { reassessClaim } = await import("../src/work-issue/reassess.ts");
    await reassessClaim(
      ref,
      repository,
      args[4],
      identity,
      currentAssessmentIdentity,
      (commit, path) => githubSourceExists(repository, commit, path),
      () => checkExternal(ref),
    );
    console.log("Dependent assessment refreshed for the unchanged starting commit.");
    return;
  }
  if (action === "setup") {
    if (args.length === 7 && args[6] !== identity.author) {
      throw new Error("The supplied author does not match the recorded working model");
    }
    const created = await setupAssessedIssue(
      ref,
      repository,
      args[4],
      identity,
      currentAssessmentIdentity,
      (commit, path) => githubSourceExists(repository, commit, path),
      () => checkExternal(ref),
    );
    console.log(`=== ASSESSED TASK READY ===
REPO_DIR: ${created.path}
BRANCH: ${created.branch}
STARTING_COMMIT: ${created.start}
DRAFT_BASE: ${created.target}
REVIEWER: ${created.reviewer}
${
      created.upstream
        ? `UPSTREAM_PR: ${repository}#${created.upstream.number} "${
          created.upstream.title.replace(/[\r\n]/g, " ")
        }"\n`
        : ""
    }=== TASK PROMPT ===
Work on the selected issue in REPO_DIR. Read its body and cited design.
Verify the prerequisite behavior and external conditions before editing. Keep the source branch untouched.
Push with the guarded push task. Create the draft against ${created.target} and keep it waiting until all prerequisites land and the final comparison receives independent review.
=== END TASK ===`);
    return;
  }
  const evidence = await readPrerequisites(githubPrerequisites(), ref, repository);
  if (action === "inspect") {
    const text = JSON.stringify({ evidence, fingerprint: await prerequisiteFingerprint(evidence) });
    if (findCredentialLiteral(text, { strict: true })) {
      throw new Error("Evidence contains credential-shaped data; inspect it privately");
    }
    console.log(text);
    return;
  }
  await checkExternal(ref);
  const home = Deno.env.get("HOME");
  if (!home) throw new Error("Home directory unavailable");
  const judgment = await readInput() as PrerequisiteJudgment;
  const id = await saveAssessment(
    home,
    identity.session,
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
