/** A signed content review in the form that the guarded post requires. It can state its range. */
export const signedReview = (reviewer: string, range?: [start: string, end: string]) =>
  [
    "## PR Review Summary",
    "**✅ Approved**",
    "### Must Fix Items\n✅ None",
    "### Checklist Verification\n- **Mergeability**: ✅ Clean." +
    (range
      ? `\n- **Scope**: ✅ Reviewed \`${range[0]}\` (exclusive) through \`${
        range[1]
      }\` (inclusive).`
      : ""),
    "### Suggestions\n✅ None",
    "### Nits\n✅ None",
    `🤖 Reviewed by ${reviewer}`,
  ].join("\n\n");

/** A real Git repository whose comparisons have the shape of GitHub's. */
export async function disposableRepo(dir: string) {
  await Deno.mkdir(dir, { recursive: true });
  const git = async (...args: string[]) => {
    const { success, stdout, stderr } = await new Deno.Command("git", { cwd: dir, args }).output();
    const text = new TextDecoder();
    if (!success) throw new Error(`git ${args[0]} failed: ${text.decode(stderr)}`);
    return text.decode(stdout).trim();
  };
  const list = async (...args: string[]) =>
    (await git("rev-list", ...args)).split("\n").filter(Boolean);
  await git("init", "-q", "-b", "dev");
  await git("config", "user.name", "Worker");
  await git("config", "user.email", "worker@example.com");
  // Git can pack its objects after any commit, and then `removeObject` has no file to move.
  await git("config", "maintenance.auto", "false");
  await git("remote", "add", "origin", "https://github.com/WebJamApps/web-jam-tools.git");
  return {
    dir,
    git,
    /** Start a new branch at a commit. */
    branch: (name: string, start: string) => git("checkout", "-q", "-b", name, start),
    async commit(
      file: string,
      content: string | Uint8Array,
      { mode = 0o644, author, trailer }: { mode?: number; author?: string; trailer?: string } = {},
    ) {
      const path = `${dir}/${file}`;
      await Deno.writeFile(
        path,
        typeof content === "string" ? new TextEncoder().encode(content) : content,
      );
      await Deno.chmod(path, mode);
      await git("add", file);
      await git(
        "commit",
        "-q",
        "-m",
        `Change ${file}`,
        ...(trailer ? ["-m", trailer] : []),
        ...(author ? ["--author", author] : []),
      );
      return await git("rev-parse", "HEAD");
    },
    /** Lose one object, and return the way to put it back. */
    async removeObject(name: string) {
      const id = await git("rev-parse", name);
      const path = `${dir}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`;
      await Deno.rename(path, `${path}.lost`);
      return () => Deno.rename(`${path}.lost`, path);
    },
    async compare(_repo: string, start: string, head: string) {
      // GitHub accepts a shortened start and answers with the full commit.
      const base = await git("rev-parse", "--verify", `${start}^{commit}`);
      const commits = await list("--reverse", `${base}..${head}`);
      const behind = await list(`${head}..${base}`);
      return {
        base_commit: { sha: base },
        merge_base_commit: { sha: await git("merge-base", base, head) },
        status: behind.length
          ? commits.length ? "diverged" : "behind"
          : commits.length
          ? "ahead"
          : "identical",
        total_commits: commits.length,
        commits: commits.map((sha) => ({ sha })),
      };
    },
  };
}
