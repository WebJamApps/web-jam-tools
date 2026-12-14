interface OpenFenceState {
  char: "`" | "~";
  length: number;
  quoteDepth: number;
  listIndent: number;
}

function peelBlockQuotes(
  line: string,
  maxQuotes?: number,
): { quoteDepth: number; content: string } {
  let rest = line;
  let quoteDepth = 0;
  while (maxQuotes === undefined || quoteDepth < maxQuotes) {
    const match = rest.match(/^\s{0,3}>(?: ?)(.*)$/);
    if (!match) break;
    quoteDepth++;
    rest = match[1];
  }
  return { quoteDepth, content: rest };
}

function columnWidth(text: string): number {
  let cols = 0;
  for (const ch of text) {
    if (ch === "\t") {
      cols += 4 - (cols % 4);
    } else {
      cols++;
    }
  }
  return cols;
}

function leadingIndentWidth(text: string): number {
  let indent = 0;
  for (const ch of text) {
    if (ch === " ") {
      indent++;
    } else if (ch === "\t") {
      indent += 4 - (indent % 4);
    } else {
      break;
    }
  }
  return indent;
}

function stripIndentColumns(text: string, maxCols: number): string {
  if (maxCols <= 0) return text;
  let cols = 0;
  let idx = 0;
  while (idx < text.length && cols < maxCols) {
    const ch = text[idx];
    if (ch === " ") {
      cols++;
      idx++;
    } else if (ch === "\t") {
      const step = 4 - (cols % 4);
      if (cols + step <= maxCols) {
        cols += step;
        idx++;
      } else {
        const remainSpaces = " ".repeat(cols + step - maxCols);
        return remainSpaces + text.slice(idx + 1);
      }
    } else {
      break;
    }
  }
  return text.slice(idx);
}

function parseOpeningFence(text: string): { char: "`" | "~"; length: number } | null {
  const match = text.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const fenceRun = match[1];
  const infoString = match[2];
  const fenceChar = fenceRun[0] as "`" | "~";
  if (fenceChar === "`" && infoString.includes("`")) {
    return null;
  }
  return { char: fenceChar, length: fenceRun.length };
}

/** Walks Markdown content while tracking fences inside list items and blockquotes. */
export function* markdownContentLines(lines: readonly string[]) {
  let openFence: OpenFenceState | null = null;
  const listIndentByDepth = new Map<number, number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (openFence !== null) {
      const peeled = peelBlockQuotes(line, openFence.quoteDepth);
      if (peeled.quoteDepth < openFence.quoteDepth) {
        openFence = null;
      } else {
        const isBlank = !/\S/.test(peeled.content);
        if (
          !isBlank &&
          openFence.listIndent > 0 &&
          leadingIndentWidth(peeled.content) < openFence.listIndent
        ) {
          openFence = null;
        } else {
          const inner = stripIndentColumns(peeled.content, openFence.listIndent);
          const closeMatch = inner.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
          if (
            closeMatch &&
            closeMatch[1][0] === openFence.char &&
            closeMatch[1].length >= openFence.length
          ) {
            openFence = null;
          } else {
            yield { lineNum, line, content: inner, quoteDepth: peeled.quoteDepth, fenced: true };
          }
          continue;
        }
      }
    }

    const { quoteDepth, content } = peelBlockQuotes(line);
    const isBlank = !/\S/.test(content);
    const indent = leadingIndentWidth(content);
    const activeListIndent = listIndentByDepth.get(quoteDepth) ?? 0;

    if (!isBlank && indent < activeListIndent) {
      listIndentByDepth.delete(quoteDepth);
    }

    const listMarkerMatch = content.match(/^(\s{0,3}(?:[-+*]|\d{1,9}[.)])\s+)(.*)$/);
    if (listMarkerMatch) {
      const markerIndent = columnWidth(listMarkerMatch[1]);
      listIndentByDepth.set(quoteDepth, markerIndent);
      const markerFence = parseOpeningFence(listMarkerMatch[2]);
      if (markerFence) {
        openFence = { ...markerFence, quoteDepth, listIndent: markerIndent };
        continue;
      }
    } else {
      const containerIndent = listIndentByDepth.get(quoteDepth) ?? 0;
      const fenceCandidate = containerIndent > 0 && indent >= containerIndent
        ? stripIndentColumns(content, containerIndent)
        : content;
      const fence = parseOpeningFence(fenceCandidate);
      if (fence) {
        openFence = {
          ...fence,
          quoteDepth,
          listIndent: indent >= containerIndent ? containerIndent : 0,
        };
        continue;
      }
    }

    yield { lineNum, line, content, quoteDepth, fenced: false };
  }
}
