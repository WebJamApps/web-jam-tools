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

/** Match Git's commit receipts and the draft helper's result in the assigned
 * session. A signed description alone cannot account for a commit. */
export function issuePublication(
  text: string,
  model: string,
  branch: string,
  url: string,
): string[] {
  const commits: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined, call: string | undefined;
  let kind: "commit" | "draft" | undefined, session: number | undefined;
  let output = "", published = false, active = false;
  let observedModel: string | undefined;
  const refuse = (): never => {
    throw new Error("The worker publication history is ambiguous");
  };
  for (const line of text.split("\n").filter(Boolean)) {
    const { type, payload: p } = JSON.parse(line);
    if (type === "event_msg") {
      if (p.type === "task_started") {
        if (active || kind) refuse();
        active = true;
        current = undefined;
        observedModel = undefined;
      }
      if (p.type === "task_complete" || p.type === "turn_aborted") {
        if (kind || (p.type === "turn_aborted" && commits.length)) refuse();
        active = false;
      }
    }
    if (type === "turn_context") {
      if (observedModel && observedModel !== p.model) refuse();
      current = p.model;
      observedModel = current;
    }
    if (type !== "response_item" || typeof p?.call_id !== "string") continue;
    if (p.type === "custom_tool_call" && p.name === "exec" && typeof p.input === "string") {
      const input = p.input;
      const commit = /\bgit\s+commit(?:\s|["'])/.test(input);
      const draft = input.includes("create-draft-pr.sh") &&
        !/--(?:check-author|dry-run|author-label)\b/.test(input);
      const follow = session !== undefined && poll(input, session);
      if (!commit && !draft && !follow) continue;
      if (
        !active || current !== model || call || seen.has(p.call_id) ||
        (!follow &&
          (kind || commit === draft || input.match(/\bexec_command\s*\(/g)?.length !== 1 ||
            /\b(?:echo|printf|cat)\s|Draft PR opened:|Draft PR updated:/.test(input)))
      ) refuse();
      call = p.call_id;
      if (!follow) kind = commit ? "commit" : "draft";
    }
    if (p.type !== "custom_tool_call_output") continue;
    if (seen.has(p.call_id)) refuse();
    if (!call || call !== p.call_id) continue;
    seen.add(call);
    call = undefined;
    const raw = commandOutput(p.output);
    const parsed = raw === undefined ? undefined : result(raw);
    if (
      !parsed ||
      (session !== undefined && parsed.session !== undefined && session !== parsed.session)
    ) return refuse();
    if (parsed.failed && parsed.session !== undefined) refuse();
    output += parsed.stdout;
    session = parsed.session;
    if (session !== undefined) continue;
    const lines = output.split(/\r?\n/);
    const receipts = lines.filter((l) =>
      l.startsWith("[" + branch + " ") || /^Draft PR (opened|updated): /.test(l)
    );
    if (receipts.length || !parsed.failed) {
      if (parsed.failed || receipts.length !== 1) refuse();
      if (kind === "commit") {
        const match = /^\[([^ ]+) ([a-f0-9]{7,40})\] /.exec(receipts[0]);
        if (!match || match[1] !== branch || published) return refuse();
        commits.push(match[2]);
      } else {
        if (
          !commits.length || published ||
          !["Draft PR opened: " + url, "Draft PR updated: " + url].includes(receipts[0])
        ) refuse();
        published = true;
      }
    }
    kind = undefined;
    output = "";
  }
  if (!published || kind || active) refuse();
  return commits;
}
