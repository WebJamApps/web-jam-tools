// The switch from Hydrogen to Helium, checked on a staged copy of the real guards, launcher lookup
// and author roster (tier-order design, "Replacing the Hydrogen label" and "The agy model guard").
// Only the copy's generated model list changes. No live agy call is made.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { AGY_MODEL_FAMILIES, agyModelLabel } from "../hooks/lib/check_agy_model.ts";
import { allowanceForWorker, assignmentAllowances } from "../src/director/record.ts";
import { supportedNewLaunch } from "../src/director/launch_models.ts";
import {
  AGY_COMMAND_TABLE,
  AGY_FLAG_CASES,
  HYDROGEN_RETIRED_COMMAND,
} from "./support/agy_command_table.ts";
import { AGY_ACCEPTED_INPUTS, AGY_ROSTER_ENTRY_BY_LABEL } from "./support/agy_signing_fixture.ts";

const REPO = new URL("..", import.meta.url).pathname;
const LIST = "skills/fix-labels/model-labels.json";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

type StagedRun = (command: string, args: string[], env?: Record<string, string>) => Promise<Run>;

/** Copy what the guards and signing read, with `dropped` labels missing from the model list. */
async function withStagedList(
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

const TABLE = "hooks/lib/check_agy_model.ts";
const table = (run: StagedRun, ...args: string[]) =>
  run("deno", ["run", "--no-config", TABLE, ...args]);

Deno.test("dropping Hydrogen makes Helium the only default and matches the design's whole command table", () =>
  withStagedList(["Hydrogen"], async (run, root) => {
    assertEquals((await table(run, "--default-models")).stdout, "Gemini Helium (High)");
    assertEquals(
      (await table(run, "--allowed-slugs")).stdout,
      "gemini-helium-high or gemini-4-neon-high or gemini-4-carbon-high or claude-sonnet-5-5-high or claude-opus-5-5-high",
    );
    // One process reads the staged table and checks every literal command against it.
    const commands = [
      ...AGY_COMMAND_TABLE,
      ...AGY_FLAG_CASES,
      [HYDROGEN_RETIRED_COMMAND, "refuse"],
    ] as const;
    const script = join(root, "check_commands.ts");
    await Deno.writeTextFile(
      script,
      `import { checkAgyModel } from "./${TABLE}";
console.log(JSON.stringify(${
        JSON.stringify(commands.map(([command]) => command))
      }.map((command) => checkAgyModel(command) === "OK" ? "allow" : "refuse")));`,
    );
    const checked = await run("deno", ["run", "--no-config", script]);
    assertEquals(checked.code, 0, checked.stderr);
    const verdicts: string[] = JSON.parse(checked.stdout);
    assertEquals(
      commands.map(([command], i) => [command, verdicts[i]]),
      commands.map(([command, expected]) => [command, expected]),
    );
  }));

Deno.test("dropping Hydrogen stops its sessions, labels and new signatures and leaves the others", () =>
  withStagedList(["Hydrogen"], async (run) => {
    for (const [model, label] of AGY_ACCEPTED_INPUTS) {
      if (!/high/i.test(model)) continue;
      const looked = await table(run, "--label", model);
      assertEquals(
        [looked.code, looked.stdout],
        label === "Hydrogen" ? [1, ""] : [0, label],
        model,
      );
    }
    for (const [label, entry] of Object.entries(AGY_ROSTER_ENTRY_BY_LABEL)) {
      const signed = await run("bash", [
        "scripts/create-draft-pr.sh",
        "--author-label",
        `agy — ${entry}`,
      ]);
      assertEquals(signed.code, label === "Hydrogen" ? 1 : 0, `${entry}: ${signed.stderr}`);
    }
    const author = (model: string) =>
      run("deno", [
        "run",
        "--allow-read",
        "--allow-run=bash",
        "scripts/running-model.ts",
        "--agy-launch-author",
        model,
      ]);
    assertEquals((await author("gemini-helium-xhigh")).stdout, "agy — Gemini Helium");
    const refused = await author("gemini-4-hydrogen-high");
    assertEquals(refused.code, 1);
    assertStringIncludes(refused.stderr, "not an approved agy model");
  }));

Deno.test("a list without Helium gives it no session, author or default", () =>
  withStagedList(["Helium"], async (run) => {
    assertEquals((await table(run, "--label", "gemini-helium-high")).code, 1);
    assertEquals((await table(run, "--default-models")).stdout, "Gemini 4 Hydrogen (High)");
    const roster = (...args: string[]) => run("bash", ["scripts/create-draft-pr.sh", ...args]);
    const listed = (await roster("--list-roster")).stdout.split("\n");
    assertEquals(listed.includes("Gemini Helium"), false);
    assertEquals(listed.includes("Gemini Hydrogen"), true);
    const refused = await roster("--author-label", "agy — Gemini Helium");
    assertEquals([refused.code, refused.stdout], [1, ""]);
    assertStringIncludes(refused.stderr, "does not name a model on the roster");
    assertEquals((await roster("--author-label", "agy — Gemini Hydrogen")).stdout, "Hydrogen");
  }));

Deno.test("every signature the draft script's help suggests is one its roster accepts", async () => {
  const roster = async (...args: string[]) => {
    const { code, stdout } = await new Deno.Command("bash", {
      args: [join(REPO, "scripts/create-draft-pr.sh"), ...args],
      stdin: "null",
    }).output();
    return { code, stdout: new TextDecoder().decode(stdout) };
  };
  const help = (await roster("--help")).stdout;
  const example = help.slice(
    help.indexOf("Required on Claude Code"),
    help.indexOf("Lands in the footer"),
  );
  const authors = [...example.matchAll(/"([^"]+ — [^"]+)"/g)].map(([, author]) => author);
  assert(authors.includes("agy — Gemini Helium"), example);
  for (const author of authors) {
    assertEquals((await roster("--check-author", author)).code, 0, author);
  }
});

Deno.test("with neither shared model the launcher stops instead of guessing a default", () =>
  withStagedList(["Hydrogen", "Helium"], async (run, root) => {
    assertEquals((await table(run, "--default-models")).stdout, "");
    const bin = join(root, "bin");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(join(bin, "agy"), `#!/bin/sh\ntouch '${root}/started'\n`, {
      mode: 0o755,
    });
    const launched = await run("bash", ["scripts/handle-agy-tasks.sh", "Fixture2389#7"], {
      PATH: `${bin}:${Deno.env.get("PATH")}`,
      AGY_MODELS: "",
    });
    assertEquals(launched.code, 1);
    assertStringIncludes(launched.stderr, "default agy model could not be read");
    assertEquals(Array.from(Deno.readDirSync(root)).some(({ name }) => name === "started"), false);
  }));

Deno.test("Helium work and Helium reviews draw on the shared Gemini allowance", () => {
  const worker = { tool: "agy", model: "gemini-helium-high", effort: "high" } as const;
  assert(supportedNewLaunch("agy", worker.model));
  assertEquals(allowanceForWorker(worker), "agy-gemini");
  assertEquals(
    assignmentAllowances(
      { skill: "work-issue", worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" } },
      "Helium",
    )?.includes("agy-gemini"),
    true,
  );
});

Deno.test("a saved record can still name a model that left the active list", () => {
  const withoutHydrogen = AGY_MODEL_FAMILIES.filter(({ label }) => label !== "Hydrogen");
  assertEquals(agyModelLabel("gemini-4-hydrogen-high", withoutHydrogen), undefined);
  assertEquals(agyModelLabel("gemini-4-hydrogen-high", AGY_MODEL_FAMILIES), "Hydrogen");
});
