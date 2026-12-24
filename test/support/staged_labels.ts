/** A copy of the real tools whose generated model list can differ from the installed one. */
import { assertEquals } from "@std/assert";
import { join } from "@std/path";

export const REPO = new URL("../..", import.meta.url).pathname;
const LIST = "skills/fix-labels/model-labels.json";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

export type StagedRun = (
  command: string,
  args: string[],
  env?: Record<string, string>,
) => Promise<Run>;

/** Copy what the guards and signing read, with `dropped` labels missing from the model list. */
export async function withStagedList(
  dropped: string[],
  test: (run: StagedRun, root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "helium-rollout-" });
  try {
    await Deno.mkdir(join(root, "skills/fix-labels"), { recursive: true });
    const copied = await new Deno.Command("cp", {
      args: [
        "-r",
        ...["hooks", "scripts", "src", "deno.json", "deno.lock"].map((p) => join(REPO, p)),
        root,
      ],
    }).output();
    assertEquals(copied.code, 0, new TextDecoder().decode(copied.stderr));
    const list = JSON.parse(await Deno.readTextFile(join(REPO, LIST)));
    list.modelLabels = list.modelLabels.filter((label: string) => !dropped.includes(label));
    await Deno.writeTextFile(join(root, LIST), JSON.stringify(list));
    await test(async (command, args, env = {}) => {
      const result = await new Deno.Command(command, {
        args,
        cwd: root,
        env: { WORKFLOW_SWITCH_PATH: "/dev/null", ...env },
        stdin: "null",
      }).output();
      const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
      return { code: result.code, stdout: text(result.stdout), stderr: text(result.stderr) };
    }, root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}
