// Detached fake Codex process used only by the isolated production-permissions test.
const [configPath, resultPath] = Deno.args;
const config = JSON.parse(await Deno.readTextFile(configPath));
await new Promise((resolve) => setTimeout(resolve, 300));
const results = [];
for (const command of config.commands) {
  const result = await new Deno.Command(command.intermediate ? config.worker : Deno.execPath(), {
    args: command.intermediate
      ? ["run", "-A", config.workerScript, config.deno, ...command.args]
      : ["task", "director:resolve-repair", ...command.args],
    cwd: config.repo,
    clearEnv: true,
    env: config.env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  results.push({
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  });
}
await Deno.writeTextFile(resultPath, JSON.stringify(results));
