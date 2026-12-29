/** Simulated private Claude Code usage display in a disposable Director home. */
export const fullWeek = `Current session
0% used
Current week (all models)
████████████████████████████████████████████████┃█ 100% used
Resets Dec 29, 7pm (America/New_York) · day 7 of 7
esc to close`;

export const availableUsage = `Current session · 2x
████████┃               ▌                          17% used
Resets 2:30am (America/New_York) · 51m of 5h

Current week (all models) · 2x
█▌                      ▌                  ┃       3% used
Resets Dec 22, 7pm (America/New_York) · day 7 of 7

Skills                  % of usage
Usage credits are off · /usage-credits to turn them on
←/→ to switch · esc to close`;

export async function installClaudeUsage(env: Record<string, string>, screen: string) {
  const bin = env.HOME + "/bin";
  await Deno.mkdir(bin, { recursive: true });
  env.PATH = bin;
  await Deno.writeTextFile(
    bin + "/tmux",
    `#!/bin/sh
set -eu
test "$1" = -S && test "$3" = -f && test "$4" = /dev/null || exit 3
test -z "\${TMUX-}\${DIRECTOR_TEST_PRIVATE-}" || exit 4
case "$5" in
  new-session)
    test "\${14}" = /usr/bin/timeout && test "\${16}" = 15s || exit 5
    test "\${17}" = claude && test "\${18}" = --safe-mode && test "\${19}" = /usage || exit 5
    printf 'start\\n' >> "$HOME/calls"
    ;;
  capture-pane) /bin/cat "$HOME/screen" ;;
  kill-server) printf 'stop\\n' >> "$HOME/calls" ;;
  *) exit 6 ;;
esac`,
  );
  await Deno.chmod(bin + "/tmux", 0o700);
  await Deno.writeTextFile(env.HOME + "/screen", screen);
}
