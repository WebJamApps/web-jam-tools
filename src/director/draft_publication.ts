/** Follow one Codex shell command through its returned process ID and read-only polls. */
function result(text: string): { stdout: string; session?: number; failed?: boolean } | undefined {
  if (!text.trimStart().startsWith("{")) return { stdout: text };
  try {
    const data = JSON.parse(text);
    const session = data.session_id;
    if (session != null && (!Number.isSafeInteger(session) || session < 1)) return;
    if (typeof data.output !== "string") return;
    if (data.exit_code != null && !Number.isSafeInteger(data.exit_code)) return;
    return {
      stdout: data.output,
      session: session ?? undefined,
      failed: data.exit_code != null && data.exit_code !== 0,
    };
  } catch {
    return;
  }
}

function commandOutput(parts: unknown): string | undefined {
  if (!Array.isArray(parts)) return;
  // Codex prepends execution metadata. Only one command result may follow it.
  const header = parts[0]?.text;
  const offset = typeof header === "string" &&
      /^Script completed\r?\nWall time:? \d+(?:\.\d+)? seconds?\r?\nOutput:\s*$/.test(header)
    ? 1
    : 0;
  if (parts.length !== offset + 1) return;
  const part = parts[offset];
  if (part?.type === "input_text" && typeof part.text === "string") return part.text;
}

function poll(input: string, session: number) {
  const matches = [...input.matchAll(/\bwrite_stdin\s*\(\s*\{([^{}]*)\}/g)];
  if (matches.length !== 1 || /\bexec_command\b/.test(input)) return false;
  const fields = matches[0][1];
  const ids = [...fields.matchAll(/(?:^|,)\s*["']?session_id["']?\s*:\s*(\d+)\s*(?=,|$)/g)];
  return ids.length === 1 && Number(ids[0][1]) === session &&
    (!fields.includes("chars") ||
      /(?:^|,)\s*["']?chars["']?\s*:\s*(?:""|'')\s*(?:,|$)/.test(fields));
}

export function publishedHere(text: string, marker: string, model: string): boolean {
  let currentModel: unknown;
  let running: number | undefined;
  let call: string | undefined;
  let publications = 0;
  let invalid = false;
  let finished = false;
  const observed = new Set<string>();
  for (const line of text.split("\n").filter(Boolean)) {
    const { type, payload } = JSON.parse(line);
    if (type === "event_msg" && payload?.type === "task_started") {
      running = undefined;
      call = undefined;
      publications = 0;
      invalid = false;
      finished = false;
      observed.clear();
    }
    if (type === "event_msg" && payload?.type === "task_complete") finished = true;
    if (type === "turn_context") currentModel = payload.model;
    if (type !== "response_item" || typeof payload?.call_id !== "string") continue;
    if (
      payload.type === "custom_tool_call" && payload.name === "exec" &&
      typeof payload.input === "string"
    ) {
      const input = payload.input;
      if (input.includes(marker)) invalid = true;
      const starts = input.includes("create-draft-pr.sh") && input.includes("--director-handoff") &&
        !input.includes("write_stdin");
      const follows = running !== undefined && poll(input, running);
      if ((starts || follows) && currentModel === model) {
        if (
          finished || call || observed.has(payload.call_id) || (starts && running !== undefined) ||
          (input.match(/\bexec_command\s*\(/g)?.length ?? 0) > 1
        ) invalid = true;
        call = payload.call_id;
      }
    }
    if (payload.type !== "custom_tool_call_output") continue;
    if (observed.has(payload.call_id)) invalid = true;
    if (!call || call !== payload.call_id) continue;
    observed.add(call);
    call = undefined;
    const output = commandOutput(payload.output);
    const parsed = output === undefined ? undefined : result(output);
    if (!parsed || finished) {
      invalid = true;
      continue;
    }
    const { session, stdout, failed } = parsed;
    // A completed failure before publication can be followed by a corrected command.
    // A marker from an earlier poll still counts against the failed command.
    if (failed && (session !== undefined || publications > 0 || stdout.includes(marker))) {
      invalid = true;
    }
    if (running !== undefined && session !== undefined && session !== running) {
      invalid = true;
    }
    running = session;
    publications += stdout.split(/\r?\n/).filter((line) => line === marker).length;
  }
  return finished && !invalid && publications === 1 && running === undefined && !call;
}
