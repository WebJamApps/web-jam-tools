import * as path from "@std/path";

/** True when `rawPath` is rooted at `file://`, `/`, `~/`, `$HOME/` or `${HOME}/`. */
export function isFullLocalPath(rawPath: string): boolean {
  return /^(?:file:\/\/|\/|~\/|\$HOME\/|\$\{HOME\}\/)/i.test(rawPath);
}

/**
 * Resolves a local path to an absolute one, decoding a `file://` URI (with or without
 * `localhost`) and expanding `~`, `$HOME` and `${HOME}`. Throws when a `file://` URI names another
 * host or no absolute path, or cannot be decoded. Shared by the runbook renderer and the runbook HTML page check so both read a path the
 * same way.
 */
export function normalizeLocalPath(
  rawPath: string,
  env?: (name: string) => string | undefined,
): string {
  const home = (env?.("HOME") ?? Deno.env.get("HOME") ?? "/home/joshua").replace(/\/+$/, "");
  let cleaned = rawPath.trim();
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(cleaned)) {
      cleaned = cleaned.slice("localhost".length);
    }
    if (!cleaned.startsWith("/")) {
      throw new Error(
        `Refusing file:// runbook path "${rawPath}": only a local absolute file URL (file:///path or file://localhost/path) names a file on this machine`,
      );
    }
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch (err) {
      throw new Error(
        `Cannot decode file:// runbook path "${rawPath}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  if (cleaned.startsWith("~/")) {
    cleaned = `${home}/${cleaned.slice(2)}`;
  } else if (cleaned === "~") {
    cleaned = home;
  } else if (cleaned.startsWith("$HOME/")) {
    cleaned = `${home}/${cleaned.slice("$HOME/".length)}`;
  } else if (cleaned.startsWith("${HOME}/")) {
    cleaned = `${home}/${cleaned.slice("${HOME}/".length)}`;
  }
  return path.resolve(cleaned);
}
