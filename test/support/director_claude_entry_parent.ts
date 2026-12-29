// A disposable process named claude supplies real ancestry to the installed verifier.
// All provider names on PATH belong to the enclosing offline fixture.
const [repo, directory] = Deno.args;
const quote = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;
// Wait until setsid's launcher has exited before the verifier reads ancestry.
let previous = 0, stable = 0;
for (let attempt = 0; attempt < 100; attempt++) {
  const parent = Deno.ppid;
  const status = await Deno.readTextFile(`/proc/${parent}/status`).catch(() => "");
  stable = parent === previous && !/^Name:\s*setsid\s*$/m.test(status) ? stable + 1 : 0;
  previous = parent;
  if (stable >= 10) break;
  await new Promise((resolve) => setTimeout(resolve, 10));
}
await Deno.writeTextFile(`${directory}/claude-ready`, "");
for (let index = 0;;) {
  try {
    await Deno.stat(`${directory}/claude-stop`);
    break;
  } catch { /* Wait for work. */ }
  let request: { command: string };
  try {
    request = JSON.parse(await Deno.readTextFile(`${directory}/claude-request-${index}.json`));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound || error instanceof SyntaxError)) throw error;
    try {
      await Deno.stat(directory);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) break;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    continue;
  }
  const shell = `source /dev/null 2>/dev/null || true && eval ${quote(request.command)}` +
    ` < /dev/null && pwd -P >| ${quote(`${directory}/claude-cwd`)}`;
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", shell],
    cwd: repo,
    stdout: "piped",
    stderr: "piped",
  }).output();
  await Deno.writeTextFile(
    `${directory}/claude-result-${index}.tmp`,
    JSON.stringify({
      code: result.code,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
    }),
  );
  await Deno.rename(
    `${directory}/claude-result-${index}.tmp`,
    `${directory}/claude-result-${index}.json`,
  );
  index++;
}
