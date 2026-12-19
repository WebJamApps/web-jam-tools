// A local executable named codex supplies ancestry; it never starts a model.
const [repo, resultPath, ...args] = Deno.args;
const result = await new Deno.Command(Deno.execPath(), {
  args: ["task", "--config", `${repo}/deno.json`, "director", ...args],
  cwd: repo,
  stdin: "null",
  stdout: "piped",
  stderr: "piped",
}).output();
await Deno.writeTextFile(
  resultPath,
  JSON.stringify({
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  }),
);
