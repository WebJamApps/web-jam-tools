/** A fenced code block or an HTML comment whose closing line has not been read yet. */
interface OpenBlock {
  /** The fence that opened a code block, or undefined for a comment. */
  fence?: string;
  quoteDepth: number;
  listIndent: number;
}

/**
 * Writes the tabs before a line's text as the spaces they stand for, so that indentation can be
 * counted in columns. A tab reaches the next multiple of four columns, and may follow a quotation
 * or list marker as well as start the line.
 */
function expandLeadingTabs(line: string): string {
  let expanded = "";
  let rest = line;
  while (true) {
    const token = rest.match(/^(?: +|\t|>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))/)?.[0];
    if (!token) return expanded + rest;
    expanded += token === "\t" ? " ".repeat(4 - expanded.length % 4) : token;
    rest = rest.slice(token.length);
  }
}

function peelBlockQuotes(
  line: string,
  maxQuotes = Infinity,
): { quoteDepth: number; content: string } {
  let content = line;
  let quoteDepth = 0;
  while (quoteDepth < maxQuotes) {
    const marker = content.match(/^ {0,3}> ?/)?.[0];
    if (!marker) break;
    quoteDepth++;
    content = content.slice(marker.length);
  }
  return { quoteDepth, content };
}

const isBlank = (text: string): boolean => !/\S/.test(text);
const indentOf = (text: string): number => text.length - text.replace(/^ +/, "").length;

function openingFence(text: string): string | undefined {
  return text.match(/^ {0,3}(`{3,}(?!.*`)|~{3,})/)?.[1];
}

function closesFence(text: string, fence: string): boolean {
  const run = text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
  return run !== undefined && run[0] === fence[0] && run.length >= fence.length;
}

/** The columns a list marker and the space after it take, or 0 when the text starts no item. */
function listMarkerWidth(text: string): number {
  const match = text.match(/^( {0,3}(?:[-+*]|\d{1,9}[.)]))( +|$)/);
  const divider = /^ {0,3}([-*])(?: *\1){2,} *$/.test(text);
  if (!match || divider) return 0;
  const [whole, marker, space] = match;
  // An item that starts blank or with indented code keeps only one of the spaces.
  return space.length > 4 || isBlank(text.slice(whole.length)) ? marker.length + 1 : whole.length;
}

/**
 * Walks Markdown content while tracking fences and HTML comments inside list items and blockquotes.
 * `commented` marks the lines of a comment that starts its own line, which a reader never sees.
 * `inListItem` says whether an earlier line's list item holds the line, and `indent` is the line's
 * indentation within that item. At four or more columns the line is an indented code block or a
 * paragraph's continuation, never a heading or a list item. In `content` the indentation is spaces.
 */
export function* markdownContentLines(lines: readonly string[]) {
  let open: OpenBlock | null = null;
  // The content indents of the open list items, outermost first, at each quotation depth.
  const listIndentsByDepth = new Map<number, number[]>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;
    const expanded = expandLeadingTabs(line);

    if (open !== null) {
      const { fence, quoteDepth, listIndent }: OpenBlock = open;
      const peeled = peelBlockQuotes(expanded, quoteDepth);
      // The block also ends where the quotation or list item holding it ends.
      if (
        peeled.quoteDepth === quoteDepth &&
        (isBlank(peeled.content) || indentOf(peeled.content) >= listIndent)
      ) {
        const inner = peeled.content.slice(listIndent);
        const fenced = fence !== undefined;
        if (fenced ? closesFence(inner, fence) : inner.includes("-->")) open = null;
        if (fenced && open === null) continue;
        yield {
          lineNum,
          line,
          content: inner,
          quoteDepth,
          fenced,
          commented: !fenced,
          inListItem: listIndent > 0,
          indent: indentOf(inner),
        };
        continue;
      }
      open = null;
    }

    const { quoteDepth, content } = peelBlockQuotes(expanded);
    const indent = indentOf(content);
    // A line ends the deeper quotations, and the list items it is not indented far enough for.
    for (const [depth, indents] of listIndentsByDepth) {
      const outer = depth === quoteDepth ? content : peelBlockQuotes(expanded, depth).content;
      if (depth > quoteDepth) listIndentsByDepth.delete(depth);
      else while (!isBlank(outer) && indentOf(outer) < (indents.at(-1) ?? 0)) indents.pop();
    }
    const listIndents = listIndentsByDepth.get(quoteDepth) ?? [];
    listIndentsByDepth.set(quoteDepth, listIndents);
    const containerIndent = listIndents.at(-1) ?? 0;

    let listIndent = containerIndent;
    let width: number;
    while ((width = listMarkerWidth(content.slice(listIndent))) > 0) {
      listIndent += width;
      listIndents.push(listIndent);
    }
    const inner = content.slice(listIndent);
    const fence = openingFence(inner);
    if (fence) {
      open = { fence, quoteDepth, listIndent };
      continue;
    }
    const commented = /^ {0,3}<!--/.test(inner);
    if (commented && !inner.includes("-->")) open = { quoteDepth, listIndent };

    const inListItem = containerIndent > 0 && indent >= containerIndent;
    yield {
      lineNum,
      line,
      content,
      quoteDepth,
      fenced: false,
      commented,
      inListItem,
      indent: inListItem ? indent - containerIndent : indent,
    };
  }
}
