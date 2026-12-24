/**
 * Read what Git prints without changing a branch name. Git allows names that begin or end with
 * Unicode spaces, or hold them, so only its own newline and tab may separate values.
 */

/** Decode Git's output whole. A name may even begin with the mark that a decoder drops. */
export const gitText = (bytes: Uint8Array): string =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

/** Git's output without the newline that ends it. */
export const gitLine = (output: string): string => output.replace(/\n$/, "");

/**
 * The commit that `git ls-remote` names for exactly this ref, when it names nothing else. Pass its
 * output as printed: one line that holds the commit, a tab and the ref.
 */
export function remoteCommit(output: string, ref: string): string | undefined {
  const line = /^([0-9a-f]{40}|[0-9a-f]{64})\t([^\t\n]+)\n?$/.exec(output);
  return line?.[2] === ref ? line[1] : undefined;
}
