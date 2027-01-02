/** Verify a dependent draft target before the shared draft script can publish it. */
import { readGitEvidence } from "../src/director/progress.ts";
import { guardDependentPublication } from "../src/work-issue/dependent_guard.ts";

if (import.meta.main) {
  try {
    if (Deno.args.length !== 1 || !Deno.args[0]) throw new Error("A draft target is required");
    const cwd = Deno.cwd();
    const branch = new TextDecoder("utf-8", { fatal: true }).decode(
      await readGitEvidence(cwd, ["symbolic-ref", "--short", "HEAD"]),
    ).trim();
    const result = await guardDependentPublication(cwd, branch, Deno.args[0]);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Dependent draft evidence is unreadable",
    );
    Deno.exit(1);
  }
}
