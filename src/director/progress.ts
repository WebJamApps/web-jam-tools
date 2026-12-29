/** A private, bounded digest of observable worktree changes; raw diffs are never logged or saved. */
import { join } from "@std/path";

const MAX_BYTES = 32 * 1024 * 1024;
export async function readGitEvidence(cwd: string, args: string[]) {
  const child = new Deno.Command("git", {
    args,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of child.stdout) {
      total += chunk.length;
      if (total > MAX_BYTES) throw new Error("Git evidence is too large");
      parts.push(chunk);
    }
  } catch (error) {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
    await child.status;
    throw error;
  }
  if (!(await child.status).success) throw new Error("Git evidence is unavailable");
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}
export async function worktreeFingerprint(cwd: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const append = (bytes: Uint8Array) => {
    size += bytes.length;
    if (size > MAX_BYTES) throw new Error("Worktree evidence is too large");
    chunks.push(bytes);
  };
  const git = (args: string[]) => readGitEvidence(cwd, args);
  const encoder = new TextEncoder();
  const addField = (bytes: Uint8Array) => {
    append(encoder.encode(`${bytes.length}:`));
    append(bytes);
  };
  addField(await git(["rev-parse", "HEAD"]));
  addField(await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  // `git diff` can refresh stale index stat data even with optional locks off.
  addField(
    await git([
      "-c",
      "diff.autoRefreshIndex=false",
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
      "--",
    ]),
  );
  const names = new TextDecoder().decode(
    await git(["ls-files", "--others", "--exclude-standard", "-z"]),
  ).split("\0").filter(Boolean).sort();
  for (const name of names) {
    if (name.startsWith("/") || name.split("/").some((part) => part === "." || part === "..")) {
      throw new Error("Invalid untracked path");
    }
    const path = join(cwd, name);
    const info = await Deno.lstat(path);
    addField(encoder.encode(name));
    if (info.isSymlink) addField(encoder.encode(`link:${await Deno.readLink(path)}`));
    else if (info.isFile && info.size <= MAX_BYTES - size) {
      const root = await Deno.realPath(cwd);
      const actual = await Deno.realPath(path);
      if (!actual.startsWith(`${root}/`)) throw new Error("Untracked file leaves the worktree");
      addField(await Deno.readFile(path));
    } else throw new Error("Untracked evidence is unavailable or too large");
  }
  const input = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    input.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
