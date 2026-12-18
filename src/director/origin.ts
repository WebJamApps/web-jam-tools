/** Accept only GitHub HTTPS or SSH origins for the expected repository. */
export function githubOriginMatches(origin: string, repository: string): boolean {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^\s?#]+)$/i.exec(origin.trim());
  return !!match && match[1].replace(/\.git$/i, "").toLowerCase() === repository.toLowerCase();
}
