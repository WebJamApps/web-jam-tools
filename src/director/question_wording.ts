/**
 * Compare how two questions are worded. Typing one differently is still the same question, but the
 * name of a file, a branch or a setting is kept exactly, so a yes about one never covers another.
 */

/** A word of prose. Only its first letter can be a capital, so `JaMmusic` and `a_b` are names. */
const PROSE = /^[(\[]*\p{Lu}?[\p{Ll}'-]*$/u;
/** Emphasis around words. It opens before a letter, so the star in `*.ts` stays. */
const EMPHASIS =
  /(^|[\s(["“])(\*{1,3}|_{1,3})(?=[\p{L}\p{N}(["“\uE000*_])([^\n]+?)(?<=\S)\2(?=[.,:;!?)\]"”*_]*(?:\s|$))/gmu;

/** A question's words. Capitals, emphasis and the punctuation that ends a word change no decision. */
function wording(text: string): string {
  const names: string[] = [];
  const keep = (name: string) => `\uE000${names.push(name) - 1}\uE001`;
  let prose = text.replace(/[\uE000\uE001]/g, "")
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code) => keep(code.trim()))
    .replace(/\\([*_`])/g, (_, character) => keep(character))
    .replace(/\\(?=[^\p{L}\p{N}\s])/gu, "");
  for (let before = ""; before !== prose;) {
    before = prose;
    // `_cache_` and `__init__` are more likely names than one emphasized word.
    prose = prose.replace(
      EMPHASIS,
      (all, lead, mark, inner) => mark[0] === "_" && !/\s/.test(inner) ? all : `${lead}${inner}`,
    );
  }
  return prose.replace(/["“”]/g, "").replaceAll("’", "'").split(/\s+/)
    .map((word) => word.replace(/[.,:;!?)]+$/, ""))
    .map((word) => PROSE.test(word) ? word.toLowerCase() : word)
    .filter(Boolean).join(" ")
    .replace(/\uE000(\d+)\uE001/g, (_, index) => names[Number(index)]);
}

/** Whether two texts are the same question, apart from how they are typed. */
export const sameWording = (one: string, other: string): boolean => wording(one) === wording(other);

/**
 * Whether a shown text has every name that a question has, typed exactly. Two file names can look
 * alike once the markup is gone, and only the one that was typed out was shown.
 */
export function showsNames(shown: string, question: string): boolean {
  if (shown.includes(question)) return true;
  const words = new Set(wording(shown).split(" "));
  return wording(question).split(" ").every((word) => PROSE.test(word) || words.has(word));
}

const CHOICE = /^\s*\d+[.)]\s+(.+)$/gm;

/** The choices that a question lists, without their numbers. */
export const choices = (text: string): string[] =>
  [...text.matchAll(CHOICE)].map(([, choice]) => wording(choice));

/** The same choices in any order, or none in either text. */
const sameChoices = (one: string, other: string) =>
  JSON.stringify(choices(one).sort()) === JSON.stringify(choices(other).sort());

/** Whether a question offers anything but yes or no, which any question can offer. */
const ownChoices = (text: string) =>
  choices(text).some((choice) => !/^(?:yes|no)\W*$/i.test(choice));

/** Whether two texts ask the same thing or offer the same choices. */
export const repeatsQuestion = (one: string, other: string): boolean =>
  sameWording(one, other) || (ownChoices(one) && sameChoices(one, other));

/** Ways to ask for a decision that leave the decision itself unchanged. */
const ASKING =
  /(?<=^| )(?:(?:should|shall|can|could|may) (?:i|we)|(?:do|would) you (?:want|like) (?:me|us) to|go ahead and|please|the|an?)(?= |$)/g;
const GENERIC = new Set(
  ("i we you me us it this these one which who what how option choice choose pick model ok okay should shall can could may will " +
    "would do does want like prefer be is are now").split(" "),
);
/** One pull request: "this PR", its number, or `repo#number "title"`. */
const OWN_PR =
  /(?:\b(?:for|of|on|in)\s+)?\b(?:this (?:PR|pull request)\b(?!\s*#?\d)|(?:PR|pull request)\s*#?(?<number>\d+)\b|(?:(?:PR|pull request)\s+)?(?<repo>\w[\w.-]*(?:\/[\w.-]+)?)#(?<cited>\d+)\b(?:\s+["“][^"”\n]*["”])?)(?:['’]s\b)?/gi;
/** Leave out the pull request that a question is about, and keep any other. */
function withoutPullRequest(text: string, own?: { repository: string; number: number }): string {
  const name = own?.repository.toLowerCase();
  return text.replace(OWN_PR, (named, ...rest) => {
    const { number, repo, cited } = rest.at(-1) as Record<string, string | undefined>;
    if (!number && !cited) return "";
    const same = Number(number ?? cited) === own?.number &&
      (!repo || [name, name?.split("/")[1]].includes(repo.toLowerCase()));
    return same ? "" : named;
  });
}

const stem = (word: string) =>
  /^[a-z]{5,}$/.test(word) ? word.replace(/(?:ing|ed|es|s|e)$/, "") : word;

/**
 * Whether two texts put the same decision to Josh in other words. Choices of their own say what is
 * being decided, so then the wording can differ more. A yes or no needs the same request.
 * `pullRequest` is the one that both are about, so naming it adds nothing.
 */
export function sameDecision(
  one: string,
  other: string,
  pullRequest?: { repository: string; number: number },
): boolean {
  if (!sameChoices(one, other)) return false;
  const [first, second] = [one, other].map((text) =>
    wording(withoutPullRequest(text.replace(CHOICE, ""), pullRequest)).replace(ASKING, "").split(
      " ",
    )
      .filter(Boolean)
  );
  if (first.length && first.join(" ") === second.join(" ")) return true;
  if (!ownChoices(one)) return false;
  const [a, b] = [first, second].map((words) =>
    words.filter((word) => !GENERIC.has(word.toLowerCase())).map(stem)
      .filter((word, index) => index > 0 || !/^(?:for|of|about|to)$/.test(word))
  );
  // "Update the branch" and "the branch updated" match. Longer questions can depend on the order.
  if (a.length <= 2) [a, b].forEach((words) => words.sort());
  return a.join(" ") === b.join(" ");
}
