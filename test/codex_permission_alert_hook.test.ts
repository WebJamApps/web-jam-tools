import { assertEquals } from "@std/assert";

Deno.test("Codex permission hook leaves the decision unanswered outside tmux", async () => {
  const home = await Deno.makeTempDir({ prefix: "codex-hook-home-" });
  try {
    const command = new Deno.Command("bash", {
      args: [new URL("../hooks/codex-permission-alert.sh", import.meta.url).pathname],
      clearEnv: true,
      env: {
        HOME: home,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const input = command.stdin.getWriter();
    await input.write(new TextEncoder().encode('{"session_id":"test","turn_id":"test"}'));
    await input.close();
    const result = await command.output();
    assertEquals(result.code, 0);
    assertEquals(new TextDecoder().decode(result.stdout), "");
    assertEquals(new TextDecoder().decode(result.stderr), "");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
