import { tmuxRunner } from "../agents-web/server.ts";
import { Messenger } from "./deliver.ts";
import { Owners } from "./owner.ts";
import { normalize, Records } from "./record.ts";
import { TmuxTerminal } from "./terminal.ts";

export function argumentsForMessage(args: string[]) {
  const [flag, n, fileFlag, file] = args;
  const invalid = new Error("Use --to NUMBER or --reply followed by --body-file FILE");
  if (flag === "--reply" && args.length === 3 && n === "--body-file" && fileFlag) {
    return { target: "reply" as const, file: fileFlag };
  }
  if (
    flag !== "--to" || args.length !== 4 || !/^(0|[1-9]\d*)$/.test(n) ||
    !Number.isSafeInteger(Number(n)) ||
    fileFlag !== "--body-file" || !file
  ) throw invalid;
  return { target: Number(n), file };
}

async function main() {
  const { target, file } = argumentsForMessage(Deno.args);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await Deno.readFile(file));
  } catch {
    throw new Error("Cannot read a valid UTF-8 message");
  }
  const body = normalize(text);
  const tmux = Deno.env.get("TMUX") ?? "";
  const pane = Deno.env.get("TMUX_PANE") ?? "";
  const home = Deno.env.get("HOME");
  if (!home || !/^\/[^,]+,\d+,\d+$/.test(tmux) || !/^%\d+$/.test(pane)) {
    throw new Error("Cannot verify sender");
  }
  const terminal = new TmuxTerminal(
    tmuxRunner(["-S", tmux.split(",")[0]]),
    new Owners(home, tmux),
    Number(pane.slice(1)),
  );
  const messenger = new Messenger(
    terminal,
    new Records(home + "/.claude/state/agent-messages"),
    home + "/.config/agent-alerts",
  );
  const delivery = await messenger.send(target, body);
  console.log("Sent to " + delivery.to.tool + " in tab " + delivery.to.tab);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not verify delivery");
    Deno.exit(1);
  }
}
