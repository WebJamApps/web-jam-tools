// A local executable named codex supplies ancestry; it never starts a model.
const [repo, resultPath, ...args] = Deno.args;
// Wait for setsid's short-lived parent to exit before reading the detached caller's ancestry.
if (Deno.env.get("DIRECTOR_TEST_DETACHED")) {
  let previous = 0, stable = 0;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const parent = Deno.ppid;
      const status = await Deno.readTextFile(`/proc/${parent}/status`);
      stable = parent === previous && !/^Name:\s*setsid\s*$/m.test(status) ? stable + 1 : 0;
      previous = parent;
      if (stable >= 10) break;
    } catch { /* Retry while setsid is exiting. */ }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function execute(
  resultFile: string,
  command: string[],
  input?: string,
  task = "director",
  env?: Record<string, string>,
) {
  if (input === "private-pty") {
    const python = await new Deno.Command("python3", {
      args: [
        `${repo}/test/support/director_repair_pty.py`,
        resultFile,
        Deno.execPath(),
        repo,
        task,
        ...command,
      ],
      stdout: "null",
      stderr: "piped",
    }).output();
    const outputPath = `${resultFile}.terminal`;
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        const stdout = await Deno.readTextFile(outputPath);
        await Deno.writeTextFile(
          resultFile,
          JSON.stringify({ code: python.code, stdout, stderr: "" }),
        );
        return;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    throw new Error("The private terminal observer did not finish");
  }
  const child = new Deno.Command(Deno.env.get("DIRECTOR_TEST_DENO") ?? Deno.execPath(), {
    args: ["task", "--config", `${repo}/deno.json`, task, ...command],
    cwd: repo,
    env,
    stdin: input ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (input) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const result = await child.output();
  await Deno.writeTextFile(
    resultFile,
    JSON.stringify({
      code: result.code,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
    }),
  );
}
if (resultPath === "--server") {
  const directory = args[0];
  for (let index = 0;;) {
    try {
      await Deno.stat(`${directory}/stop`);
      break;
    } catch { /* Keep servicing the local fixture. */ }
    try {
      const request = JSON.parse(await Deno.readTextFile(`${directory}/request-${index}.json`));
      await execute(
        `${directory}/result-${index}.json`,
        request.args,
        request.input,
        request.task,
        request.env,
      );
      index++;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound || error instanceof SyntaxError)) throw error;
      try {
        await Deno.stat(directory);
      } catch {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
} else {
  const inputPath = Deno.env.get("DIRECTOR_TEST_INPUT");
  await execute(resultPath, args, inputPath ? await Deno.readTextFile(inputPath) : undefined);
}
