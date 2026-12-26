import type { Tool } from "./record.ts";

export interface Screen {
  lines: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  viewers: string;
  cursorVisible?: boolean;
  dimHint?: boolean;
}

export const codexHint = "Ask Codex to do anything";

const prompts =
  /do you want to proceed|press enter to confirm|tab\s+amend|enter\s+(?:to\s+)?(?:confirm|select)|permission required|allow (?:once|always)|\(y\/n\)|approve (?:this|command)|would you like to|choose (?:an option|one)|↑.*↓/i;
const activity =
  /esc to (?:interrupt|cancel)|quota (?:exceeded|reached)|usage limit|press .* to continue|\bworking\s*\(/i;

export function inspect(s: Screen, tool: Tool, draft = "") {
  if (
    !Number.isInteger(s.width) || s.width < 4 || s.height !== s.lines.length ||
    !Number.isInteger(s.y) || !Number.isInteger(s.x) || s.x < 0 || s.x >= s.width || s.y < 0 ||
    s.y >= s.height
  ) return "unknown";
  const marker = { claude: "❯", codex: "›", agy: ">" }[tool];
  let start = s.y;
  while (start >= 0 && !s.lines[start].startsWith(marker)) start--;
  // Status can sit just above the composer or in its footer. Without a
  // visible composer a dialog can occupy the whole pane.
  const top = start < 0 || s.cursorVisible === false ? 0 : Math.max(0, start - 2);
  const visible = s.lines.slice(top).join("\n");
  if (prompts.test(visible)) return "prompt";
  if (activity.test(visible)) return "busy";
  if (s.cursorVisible === false) return "unknown";
  if (start < 0) return "unknown";
  const rows = s.lines.slice(start, s.y + 1);
  const line = rows[0];
  const gap = line[1];
  if (gap && gap !== " " && !(tool === "claude" && gap === "\u00a0")) return "unknown";
  const hint = tool === "codex" && s.dimHint && line === marker + " " + codexHint;
  if (start === s.y && s.x === 2 && (line.length <= 2 || hint)) return "empty";
  if (!draft) return "draft";
  // tmux trims trailing cells. Accept only a fully visible hard wrap, with no
  // guessed spaces, paste previews, hidden lines, or ambiguous display widths.
  if (!readable(draft)) return "draft";
  if (s.x !== rows.at(-1)!.length) return "draft";
  let hard = "";
  let hardWrap = true;
  for (const [i, row] of rows.entries()) {
    if (i < rows.length - 1 && row.length !== s.width) {
      hardWrap = false;
      break;
    }
    hard += i === 0 ? row.slice(2) : row;
  }
  if (hardWrap && hard) {
    if (hard === draft) return "exact";
    if (draft.startsWith(hard)) return "partial";
  }
  if (tool === "codex" && rows.length > 1) {
    // Codex indents wrapped composer lines by two spaces and wraps on word
    // boundaries. Require every break to match a true wrap at the viewport edge.
    let pos = 0;
    let ok = true;
    for (const [i, row] of rows.entries()) {
      if (i > 0 && !row.startsWith("  ")) {
        ok = false;
        break;
      }
      const chunk = row.slice(2);
      if (i > 0) {
        const prev = rows[i - 1];
        const nextWord = /^(\S*)/.exec(chunk)![1].length;
        if (draft[pos] === " ") {
          if (prev.length + 1 + nextWord <= s.width) {
            ok = false;
            break;
          }
          pos++;
        } else if (prev.length !== s.width) {
          ok = false;
          break;
        }
      }
      if (!draft.startsWith(chunk, pos)) {
        ok = false;
        break;
      }
      pos += chunk.length;
    }
    if (ok && pos > 0) return pos === draft.length ? "exact" : "partial";
  }
  return "draft";
}

// Codex hides its idle shortcut hint from the bottom status line once text is
// entered in the composer. Normalize only that exact prefix when comparing
// footer rows so unrelated footer changes or extra lines still abort Enter.
const codexShortcutHint = /^ {2}(?:← for agents · )?\? for shortcuts(?=$|\s)/;

export function footerRows(s: Screen, tool: Tool): string[] {
  const rows = s.lines.slice(s.y + 1);
  if (tool !== "codex") return rows.filter((line) => line.length);
  return rows
    .map((line) => line.replace(codexShortcutHint, (match) => " ".repeat(match.length)))
    .filter((line) => line.trim().length);
}

// ASCII and ordinary Latin letters are one terminal cell each. Combining
// characters, wide glyphs and emoji need an independent display-width proof.
const readable = (text: string) => /^[\x20-\x7e\u00c0-\u024f]+$/u.test(text);

export function fits(s: Screen, text: string) {
  // Include a spare cursor cell. Unknown terminal cell widths are refused.
  return readable(text) && text.length + 2 < s.width * (s.height - s.y) &&
    (text.length + 2) % s.width !== 0;
}
