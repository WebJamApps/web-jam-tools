/** Find out whether an issue names a design, by reading each Markdown reference as a whole. */

/** A link's destination, which can hold spaces only between angle brackets. */
const DESTINATION = String.raw`(?:<([^<>\n]*)>|((?:[^\s()<>]|\([^\s()<>]*\))+))`;
const TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?`;

/** Parts that hold one reference each. Anything else is plain text, where a space ends a path. */
const UNITS = new RegExp(
  [
    // A fenced block
    "^ {0,3}(`{3,}|~{3,})[^\\n]*\\n([\\s\\S]*?)(?:^ {0,3}\\1[`~]*[ \\t]*$|(?![\\s\\S]))",
    // A code span, which can continue on the next line but not in the next paragraph
    "(?<!`)(`+)(?!`)((?:(?!\\n[ \\t]*\\n)[\\s\\S])+?)(?<!`)\\3(?!`)",
    // A link. Its label can show any text, so only the destination counts.
    String.raw`\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(\s*${DESTINATION}${TITLE}\s*\)`,
    // A link definition, as in "[design]: https://..."
    String.raw`^ {0,3}\[[^\]^\n][^\]\n]*\]:[ \t]*${DESTINATION}${TITLE}[ \t]*$`,
    // A link in angle brackets, an HTML tag or a comment
    String.raw`<(?=[\w/~!])([^<>\n]*)>`,
  ].join("|"),
  "gm",
);
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** What can follow a path that is a whole unit: an anchor, a query or a line number. */
const PLACE = /^(?:[?#].*|:\d+)?$/;
/** What can follow a path in plain text, up to the next space. */
const ENDS = /^(?:[?#]\S*|(?::\d+)?(?:['’]s)?[.,;:!?)\]}"'”’*_]*(?:\|\S*)?)$/;
/** What comes before only part of a longer path, or a link that is not closed properly. */
const CONTINUES = /(?:[\p{L}\p{M}\p{N}_.~/%\\@+=-]|\]\()$/u;
const QUOTES: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" };

/** Whether a unit is this reference and nothing else. */
function isReference(unit: string | undefined, name: string): boolean {
  const path = unit?.trim().replace(/^file:\/\//, "");
  return !!path?.startsWith(name) && PLACE.test(path.slice(name.length));
}

/** Whether plain text has this reference as a whole word. */
function inPlainText(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const before = text.slice(0, at).replace(/file:\/\/$/, "");
    const after = text.slice(at + name.length), word = /^\S*/.exec(after)![0];
    const quote = QUOTES[before.slice(-1)];
    // "design.md (copy).md" is one file name, and quotes hold one name as well.
    const longer = /^\s*\([^()\n]*\)\.\w/.test(after) || quote && !word.includes(quote);
    if (!CONTINUES.test(before) && ENDS.test(word) && !longer) return true;
  }
  return false;
}

/** Whether the text names one of these paths or links, and not only a longer one that contains it. */
export function hasDesignReference(text: string, names: string[]): boolean {
  const units: (string | undefined)[] = [];
  const plain = text.replace(UNITS, (...match) => {
    const [, , block, , code, angled, bare, defAngled, defBare, tag] = match;
    const href = tag === undefined ? null : HREF.exec(tag);
    units.push(...(block ?? "").split("\n"), code, angled, bare, defAngled, defBare, tag);
    units.push(href?.[1] ?? href?.[2]);
    return " ";
  });
  return names.some((name) =>
    units.some((unit) => isReference(unit, name)) || inPlainText(plain, name)
  );
}
