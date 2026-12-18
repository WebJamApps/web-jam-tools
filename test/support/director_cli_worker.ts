// An unknown intermediate process, standing in for an accidental inherited worker context.
const [deno, ...args] = Deno.args;
const result = await new Deno.Command(deno, {
  args: ["task", "director:resolve-repair", ...args],
  stdin: "null",
  stdout: "inherit",
  stderr: "inherit",
}).output();
Deno.exit(result.code);
