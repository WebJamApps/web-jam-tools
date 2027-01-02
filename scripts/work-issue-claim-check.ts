/** Refuse legacy setup when a standalone dependent setup already owns this issue. */
import { directorStateDir } from "../src/director/store.ts";
import { readStandaloneClaim } from "../src/work-issue/claims.ts";

if (import.meta.main) {
  try {
    const [repo, number, ...rest] = Deno.args;
    if (
      !repo || !/^[A-Za-z0-9_.-]+$/.test(repo) || !/^[1-9][0-9]*$/.test(number ?? "") || rest.length
    ) {
      throw new Error("A repository and issue are required");
    }
    const claim = await readStandaloneClaim(directorStateDir(), {
      repo: `WebJamApps/${repo}`,
      number: Number(number),
    });
    if (claim) throw new Error("An existing standalone work claim needs reconciliation");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Standalone ownership is unreadable");
    Deno.exit(1);
  }
}
