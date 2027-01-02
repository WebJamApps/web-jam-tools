/**
 * Find out whether an issue names a design, by reading its Markdown the way GitHub shows it.
 *
 * A link counts by where it goes and never by its label. A comment counts for nothing. Where the
 * Markdown leaves a doubt, the path does not count.
 */

/** A URI scheme such as "https://", where ":45" belongs to the path and not a line shorthand. */
const URL_SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;
/** What can follow a URL or link destination: an anchor or a query. */
const URL_PLACE = /^(?:[?#].*)?$/;
/** What can follow a local file path in code or plain-unit form: an anchor, a query or a line number. */
const LOCAL_PLACE = /^(?:[?#].*|:\d+)?$/;
/** What can follow a URL or file URI in plain text, up to the next space. */
const URL_ENDS = /^(?:[?#]\S*|(?:['’]s)?[.,;:!?)\]}"'”’*_]*(?:\|\S*)?)$/;
/** What can follow a local file path in plain text, up to the next space. */
const LOCAL_ENDS = /^(?:[?#]\S*|(?::\d+)?(?:['’]s)?[.,;:!?)\]}"'”’*_]*(?:\|\S*)?)$/;
/** What comes before only part of a longer path, or a link that is not closed properly. */
const CONTINUES = /(?:[\p{L}\p{M}\p{N}_.~/%\\@+=-]|\]\()$/u;
const QUOTES: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" };

/** What can stand before a block inside a list or a quotation. */
const INSIDE = String.raw`[ \t]*(?:(?:>|[-*+][ \t]|\d+[.)][ \t])[ \t]*)*`;
/** A link's destination, which can hold spaces only between angle brackets. */
const DESTINATION = String.raw`(?:<([^<>\n]*)>|(?!<)((?:[^\s()]|\([^\s()]*\))+))`;
const TITLE = String
  .raw`(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?`;
/** As in "[design]: https://...", which shows nothing until a link uses it. */
const DEFINITION = new RegExp(
  String.raw`${INSIDE}\[((?:\\.|[^[\]\\^])(?:\\.|[^[\]\\])*)\]:[ \t]*\n?[ \t]*` +
    String.raw`${DESTINATION}${TITLE}[ \t]*(?=\n|$)`,
  "y",
);
/** A footnote with all its lines. It shows only when something points to it, so it never counts. */
const FOOTNOTE = new RegExp(
  String.raw`${INSIDE}\[\^[^\]\n]+\]:[^\n]*(?:\n[ \t]*\S[^\n]*|\n+[ \t]{4,}[^\n]*)*`,
  "y",
);
const FENCE = new RegExp(`${INSIDE}(?:(\`{3,})[^\`\\n]*|(~{3,})[^\\n]*)(?:\\n|$)`, "y");
/** A code span, which can continue on the next line but not in the next paragraph. */
const CODE = /(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])+?)(?<!`)\1(?!`)/y;
const ESCAPED = /\\[!-/:-@[-`{-~]/y;
/** A comment, or another part of HTML that GitHub never shows. One without an end hides the rest. */
const HIDDEN =
  /<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![a-z][^>]*(?:>|$)/iy;
const TAG = /<([a-z][a-z\d-]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^"'<>])*)>|<\/([a-z][a-z\d-]*)\s*>/iy;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
/** Tags that leave the words around them in one piece, as in "design.md<b>.bak</b>". */
const JOINS =
  /^(?:a|abbr|b|big|cite|del|em|font|i|img|ins|mark|q|s|small|span|strike|strong|sub|sup|u|var|wbr)$/i;
/** The end of each tag whose words are read as one part. */
const CLOSING: Record<string, RegExp> = {
  a: /<\/a\s*>/gi,
  code: /<\/code\s*>/gi,
  kbd: /<\/kbd\s*>/gi,
  pre: /<\/pre\s*>/gi,
  samp: /<\/samp\s*>/gi,
  tt: /<\/tt\s*>/gi,
};
const CLOSING_FENCE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/gm;
const ANGLED = /<(?=[\w/~])([^<>\n]*)>/y;
const INLINE_LINK = new RegExp(String.raw`\(\s*${DESTINATION}${TITLE}\s*\)`, "y");
const REFERENCE = /\[((?:\\.|[^[\]\\])*)\]/y;
const WORDS = /[^\\`<[\]\n]+/y;

/** The match that starts exactly here, or the next one for a pattern that can search. */
function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** Link names are compared without case, and any space counts as one. */
const linkName = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

interface Unit {
  text: string;
  /** True when the text is a Markdown/HTML link destination or autolink, never local shorthand. */
  link: boolean;
}

interface Shown {
  /** Parts that hold one reference each, such as a code span or a link's destination. */
  units: Unit[];
  /** The other words, where a space ends a path. */
  plain: string;
}

/** What the text shows. This also adds each link definition, and the first one for a name wins. */
function shown(text: string, definitions: Map<string, string>): Shown {
  const units: Unit[] = [], unclosed = new Set<string>();
  const open: { at: number; plain: number; units: number; image: boolean }[] = [];
  let plain = "", at = 0;

  /** Everything up to this closing tag, or nothing if there is none. */
  const upTo = (tag: string, from: number): { body: string; end: number } | undefined => {
    if (unclosed.has(tag)) return undefined;
    const closing = CLOSING[tag], found = matchAt(closing, text, from);
    if (!found) unclosed.add(tag);
    return found ? { body: text.slice(from, found.index), end: closing.lastIndex } : undefined;
  };

  while (at < text.length) {
    if (at === 0 || text[at - 1] === "\n") {
      const definition = matchAt(DEFINITION, text, at);
      if (definition) {
        const name = linkName(definition[1]);
        if (!definitions.has(name)) definitions.set(name, definition[2] ?? definition[3]);
        at += definition[0].length;
        continue;
      }
      const footnote = matchAt(FOOTNOTE, text, at);
      if (footnote) {
        at += footnote[0].length;
        continue;
      }
      const fence = matchAt(FENCE, text, at);
      if (fence) {
        const from = at + fence[0].length, mark = fence[1] ?? fence[2];
        let end = matchAt(CLOSING_FENCE, text, from);
        while (end && !end[1].startsWith(mark)) end = CLOSING_FENCE.exec(text);
        units.push(
          ...text.slice(from, end?.index).split("\n").map((line) => ({
            text: line.replace(/^[ \t>]+/, ""),
            link: false,
          })),
        );
        plain += "\n";
        at = end ? end.index + end[0].length : text.length;
        continue;
      }
    }
    const found = matchAt(WORDS, text, at) ?? matchAt(ESCAPED, text, at);
    if (found) {
      plain += found[0];
      at += found[0].length;
      continue;
    }
    const code = matchAt(CODE, text, at);
    if (code) {
      units.push({ text: code[2], link: false });
      plain += " ";
      at += code[0].length;
      continue;
    }
    const hidden = matchAt(HIDDEN, text, at);
    if (hidden) {
      at += hidden[0].length;
      continue;
    }
    const tag = matchAt(TAG, text, at);
    if (tag) {
      const name = (tag[1] ?? tag[3]).toLowerCase();
      at += tag[0].length;
      const href = name === "a" && tag[1]
        ? [...tag[2].matchAll(ATTRIBUTE)].find((item) => item[1].toLowerCase() === "href")
        : undefined;
      if (href) {
        units.push({ text: href[2] ?? href[3] ?? href[4] ?? "", link: true });
        plain += " ";
        // The words inside are only its label.
        at = upTo("a", at)?.end ?? text.length;
      } else if (tag[1] && name !== "a" && Object.hasOwn(CLOSING, name)) {
        const inside = upTo(name, at);
        if (inside) {
          units.push(...inside.body.split("\n").map((line) => ({ text: line, link: false })));
          at = inside.end;
        }
        plain += " ";
      } else if (!JOINS.test(name)) plain += " ";
      continue;
    }
    const angled = matchAt(ANGLED, text, at);
    if (angled) {
      units.push({ text: angled[1], link: true });
      // After a broken tag, as in '<a href="other.md>design.md', the next word is part of it.
      plain += /\s/.test(angled[1]) ? "=" : " ";
      at += angled[0].length;
      continue;
    }
    if (text[at] === "[") {
      open.push({ at, plain: plain.length, units: units.length, image: text[at - 1] === "!" });
    }
    const label = text[at] === "]" ? open.pop() : undefined;
    if (label) {
      const inline = matchAt(INLINE_LINK, text, at + 1);
      const reference = inline ? null : matchAt(REFERENCE, text, at + 1);
      const own = linkName(text.slice(label.at + 1, at));
      const defined = definitions.get(reference?.[1].trim() ? linkName(reference[1]) : own);
      const unfinished = !inline && text[at + 1] === "(";
      if (inline || reference || unfinished || defined !== undefined) {
        plain = plain.slice(0, label.plain) + (unfinished ? "](" : " ");
        units.length = label.units;
        const destination = inline ? inline[1] ?? inline[2] : unfinished ? undefined : defined;
        if (destination !== undefined && !label.image) {
          units.push({ text: destination, link: true });
        }
        at += 1 + (unfinished ? 1 : (inline ?? reference)?.[0].length ?? 0);
        continue;
      }
    }
    // Nothing starts here, so these marks are only text.
    const marks = /^(?:`+|[\s\S])/.exec(text.slice(at, at + 1000))![0];
    plain += marks;
    at += marks.length;
  }
  return { units, plain };
}

/** Whether a unit is this reference and nothing else. */
function isReference(unit: Unit, name: string): boolean {
  const trimmed = unit.text.trim();
  const isFileUri = name.startsWith("/") && trimmed.startsWith("file://");
  const path = isFileUri ? trimmed.slice("file://".length) : trimmed;
  const place = unit.link || isFileUri || URL_SCHEME.test(name) ? URL_PLACE : LOCAL_PLACE;
  return path.startsWith(name) && place.test(path.slice(name.length));
}

/** Whether plain text has this reference as a whole word. */
function inPlainText(text: string, name: string): boolean {
  const url = URL_SCHEME.test(name);
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const rawBefore = text.slice(0, at);
    const isFileUri = name.startsWith("/") && /file:\/\/$/.test(rawBefore);
    const before = isFileUri ? rawBefore.slice(0, -"file://".length) : rawBefore;
    const after = text.slice(at + name.length), word = /^\S*/.exec(after)![0];
    const quote = QUOTES[before.slice(-1)];
    const ends = url || isFileUri ? URL_ENDS : LOCAL_ENDS;
    // "design.md (copy).md" is one file name, and quotes hold one name as well.
    const longer = /^\s*\([^()\n]*\)\.\w/.test(after) || quote && !word.includes(quote);
    if (!CONTINUES.test(before) && ends.test(word) && !longer) return true;
  }
  return false;
}

/** Whether the text names one of these paths or links, and not only a longer one that contains it. */
export function hasDesignReference(text: string, names: string[]): boolean {
  const body = text.replace(/\r\n?/g, "\n"), definitions = new Map<string, string>();
  // A link can use a definition that comes later, so the first reading only finds those.
  shown(body, definitions);
  const { units, plain } = shown(body, definitions);
  return names.some((name) =>
    units.some((unit) => isReference(unit, name)) || inPlainText(plain, name)
  );
}
