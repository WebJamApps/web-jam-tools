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
    if (
      (i < rows.length - 1 && row.length !== s.width) ||
      (tool === "codex" && i > 0 && row.startsWith("  "))
    ) {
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
    // boundaries. Require every break to be strictly below full width so a
    // consumed space cannot look identical to a hard mid-word wrap.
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
        if (
          prev.length >= s.width || nextWord === 0 ||
          draft[pos] !== " " || draft[pos + 1] === " " ||
          prev.length + 1 + nextWord <= s.width
        ) {
          ok = false;
          break;
        }
        pos++;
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
// entered in the composer. Allow only that exact prefix to disappear from the
// original bottom status line so extra composer lines still abort Enter.
const codexShortcutHint = /^ {2}(?:← for agents · )?\? for shortcuts(?=$|\s)/;

export function sameFooter(initial: Screen, current: Screen, tool: Tool): boolean {
  const prior = initial.lines.slice(initial.y + 1).filter((line) => line.length);
  const after = current.lines.slice(current.y + 1).filter((line) => line.length);
  if (tool !== "codex") {
    return after.length === prior.length && after.every((line, i) => line === prior[i]);
  }
  let p = 0;
  let a = 0;
  let usedHint = false;
  while (p < prior.length) {
    const priorLine = prior[p];
    const afterLine = after[a];
    if (afterLine === priorLine) {
      p++;
      a++;
      continue;
    }
    if (!usedHint && p === prior.length - 1 && codexShortcutHint.test(priorLine)) {
      usedHint = true;
      const stripped = priorLine.replace(codexShortcutHint, (match) => " ".repeat(match.length));
      if (stripped.trim().length === 0) {
        p++;
        continue;
      }
      if (afterLine === stripped) {
        p++;
        a++;
        continue;
      }
    }
    return false;
  }
  return a === after.length;
}

// ASCII and ordinary Latin letters are one terminal cell each. Combining
// characters, wide glyphs and emoji need an independent display-width proof.
const readable = (text: string) => /^[\x20-\x7e\u00c0-\u024f]+$/u.test(text);

function codexWrappedRows(text: string, width: number): number[] | null {
  const rows: number[] = [];
  let current = 2;
  let i = 0;
  while (i < text.length) {
    if (text[i] === " ") {
      let end = i;
      while (end < text.length && text[end] === " ") end++;
      const spaces = end - i;
      let wordEnd = end;
      while (wordEnd < text.length && text[wordEnd] !== " ") wordEnd++;
      const nextWord = wordEnd - end;
      if (spaces === 1 && nextWord > 0 && current > 2 && current + 1 + nextWord > width) {
        rows.push(current);
        current = 2;
        i = end;
        continue;
      }
      // Repeated spaces that reach or trigger a wrap create an uncertain break
      // that inspect() refuses before Enter; refuse them before typing.
      if (
        spaces > 1 &&
        (current + spaces >= width || (nextWord > 0 && current + spaces + nextWord > width))
      ) {
        return null;
      }
      if (current >= width) {
        rows.push(width);
        current = 2;
      }
      current += spaces;
      i = end;
      continue;
    }
    let wordEnd = i;
    while (wordEnd < text.length && text[wordEnd] !== " ") wordEnd++;
    let rem = wordEnd - i;
    while (current + rem > width) {
      rows.push(width);
      rem -= width - current;
      current = 2;
    }
    current += rem;
    i = wordEnd;
  }
  rows.push(current);
  return rows;
}

export function fits(s: Screen, text: string, tool?: Tool) {
  if (!readable(text) || s.width < 4 || s.y < 0 || s.y >= s.height) return false;
  // Include a spare cursor cell. Unknown terminal cell widths are refused.
  if (text.length + 2 >= s.width * (s.height - s.y)) return false;
  if (tool === "codex") {
    const rows = codexWrappedRows(text, s.width);
    return rows !== null && rows.length <= s.height - s.y && rows.at(-1)! < s.width;
  }
  return (text.length + 2) % s.width !== 0;
}
