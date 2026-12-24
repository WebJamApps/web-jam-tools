// Record the reviewed digests after Gate 2. This command cannot grant Gate 1 approval,
// edit the installed skill, merge a PR, or remove the old master.
import * as path from "@std/path";
import { markdownContentLines } from "../shared/markdown_lines.ts";
import { getDesignRunRecordPath, loadDesignRun } from "./design_run.ts";
import { expandHome, isCanonicalDesignPath } from "./gate1.ts";
import { lintDesignDocFile } from "./lint_doc.ts";
import { computeFingerprint, getGate1RecordPath, withGate1RecordLock } from "./gate1_record.ts";
import {
  approvalAt,
  assertApprovedMove,
  ownerPath,
  physicalRoot,
  readRegular,
  skillGit,
  type SkillMove,
  skillMoves,
  sourcePath,
  toolsClone,
  verifyPublicationRows,
  verifyPublicContent,
} from "./skill_design.ts";

function skillDraft(plan: string): string {
  const lines: string[] = [];
  let inside = false;
  for (const { content, quoteDepth, fenced } of markdownContentLines(plan.split(/\r?\n/))) {
    if (quoteDepth || fenced) continue;
    const heading = content.trim();
    if (/^#{1,2}\s/.test(heading)) {
      if (inside) break;
      inside = heading === "## Skill draft";
    } else if (inside) lines.push(content);
  }
  return lines.join("\n");
}

// A replacement screening is visible only after the new approved plan and both files pass.
function saveScreening(file: string, move: SkillMove) {
  const temp = file + "." + crypto.randomUUID();
  Deno.writeTextFileSync(temp, JSON.stringify(move, null, 2) + "\n", {
    createNew: true,
    mode: 0o600,
  });
  try {
    Deno.renameSync(temp, file);
  } catch (error) {
    Deno.removeSync(temp);
    throw error;
  }
}

function storeOnce(file: string, value: string) {
  try {
    Deno.writeTextFileSync(file, value, { createNew: true, mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists) || readRegular(file) !== value) throw error;
  }
}

export async function recordSkillMove(
  runId: string,
  skill: string,
  original: string,
  planFingerprint: string,
  publicFingerprint: string,
  mergeCommit?: string,
) {
  const destination = ownerPath(skill);
  const runDir = path.dirname(getDesignRunRecordPath(runId));
  const relative = path.relative(toolsClone(), destination);
  const staged = path.join(runDir, relative);
  const source = sourcePath(path.resolve(expandHome(original)));
  const dir = path.dirname(staged);
  return await withGate1RecordLock(path.join(runDir, "..", "records"), async () => {
    const run = await loadDesignRun(runId);
    const root = physicalRoot(run.root);
    if (!isCanonicalDesignPath(root, source)) throw new Error("Invalid source: " + source);
    const moves = skillMoves(undefined);
    const existing = moves.find((m) => m.destination === destination || m.source === source);
    if (
      existing &&
      (existing.runId !== runId || existing.destination !== destination ||
        existing.source !== source || existing.root !== root)
    ) {
      throw new Error("Conflicting skill design publication: " + destination);
    }
    const sameScreen = existing?.publicFingerprint === publicFingerprint &&
      existing.planFingerprint === planFingerprint;
    if (existing?.mergeCommit) {
      if (!sameScreen || existing.mergeCommit !== mergeCommit) {
        throw new Error("Merge already pinned");
      }
      return;
    }
    const revision = run.revisions.findLast((r) => r.path === source);
    const approvedAt = approvalAt(source)?.approvedAt;
    if (!revision || !approvedAt) throw new Error("No approved revision in this run");
    const move: SkillMove = {
      root,
      source,
      destination,
      runId,
      approvedAt,
      sourceFingerprint: revision.fingerprint,
      publicFingerprint,
      publicCopyBound: true,
      planFingerprint,
    };
    assertApprovedMove(move);
    const plan = readRegular(path.join(runDir, "plan.md"));
    const section = skillDraft(plan);
    if (computeFingerprint(plan) !== planFingerprint) throw new Error("Approved plan changed");
    const candidate = readRegular(staged);
    if (computeFingerprint(candidate) !== publicFingerprint) {
      throw new Error("Screened copy changed");
    }
    verifyPublicContent(candidate);
    verifyPublicationRows(readRegular(source), candidate);
    // Bind the pair on one line. A digest listed for another skill cannot authorize this copy.
    const bound = section.split("\n").some((line) => {
      const fields = Array.from(line.matchAll(/`([^`\n]+)`/g), (m) => expandHome(m[1]));
      return fields.some((field, i) =>
        path.isAbsolute(field) && sourcePath(field) === source &&
        fields[i + 1] === move.sourceFingerprint && fields[i + 2] === relative &&
        fields[i + 3] === publicFingerprint
      );
    });
    if (!bound || !section.includes("`skills/" + skill + "/SKILL.md`")) {
      throw new Error(
        "In the approved Skill draft list the source, source fingerprint, destination and public fingerprint in backticks on one line, plus the skill instructions: " +
          relative,
      );
    }
    if (!(await lintDesignDocFile(source, { dropboxDir: root })).valid) {
      throw new Error("Original design must pass private lint before publication: " + source);
    }
    assertApprovedMove(move);
    const inventory = path.join(dir, "publication.json");
    if (mergeCommit === undefined) {
      try {
        Deno.lstatSync(destination);
        throw new Error("Skill design path already occupied: " + destination);
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
      if (existing && !sameScreen && existing.planFingerprint === planFingerprint) {
        throw new Error("Approve a new plan before replacing the screened copy at " + destination);
      }
      if (
        existing?.publicCopyBound && existing.approvedAt === approvedAt &&
        existing.sourceFingerprint === move.sourceFingerprint
      ) {
        const prior = new Set(existing.priorScreens);
        prior.add(existing.publicFingerprint);
        prior.delete(publicFingerprint);
        if (prior.size) move.priorScreens = [...prior];
      }
      saveScreening(inventory, move);
      return;
    }
    if (
      !existing || !sameScreen || !existing.publicCopyBound ||
      !/^[0-9a-f]{40}$/.test(mergeCommit) || existing.approvedAt !== approvedAt ||
      existing.sourceFingerprint !== revision.fingerprint
    ) throw new Error("No matching screened move for this merge");
    const git = (...args: string[]) => skillGit(toolsClone(), ...args).trim();
    git("merge-base", "--is-ancestor", mergeCommit, "refs/remotes/origin/dev");
    git("merge-base", "--is-ancestor", mergeCommit, "HEAD");
    const instructions = path.join(path.dirname(destination), "SKILL.md");
    const installed = readRegular(instructions);
    const link = installed.match(/^Requirements:\s*`([^`\n]+)`/m)?.[1];
    if (
      !link || path.resolve(path.dirname(destination), expandHome(link)) !== destination ||
      installed !== skillGit(toolsClone(), "show", "HEAD:skills/" + skill + "/SKILL.md")
    ) {
      throw new Error("Installed skill does not point to the published design: " + instructions);
    }
    if (
      git("symbolic-ref", "HEAD") !== "refs/heads/dev" ||
      git("rev-parse", "HEAD:" + relative) !== git("rev-parse", mergeCommit + ":" + relative) ||
      readRegular(destination) !== candidate ||
      skillGit(toolsClone(), "show", mergeCommit + ":" + relative) !== candidate
    ) {
      throw new Error("Installed skill design differs from the merged publication");
    }
    // Serialize the handover with a writer that may already have read either record.
    await withGate1RecordLock(
      getGate1RecordPath(source),
      () =>
        withGate1RecordLock(getGate1RecordPath(destination), () => {
          assertApprovedMove(move);
          storeOnce(path.join(dir, "merge-commit"), mergeCommit);
          return Promise.resolve();
        }),
    );
  });
}

if (import.meta.main) {
  const [run, skill, source, plan, screened, commit] = Deno.args;
  if (Deno.args.length < 5 || Deno.args.length > 6) {
    throw new Error(
      "Expected run-id skill original-path approved-plan-sha256 screened-sha256 [merged-commit]",
    );
  }
  await recordSkillMove(run, skill, source, plan, screened, commit);
}
