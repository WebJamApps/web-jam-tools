import { dirname, fromFileUrl, join, resolve } from "@std/path";
import { alertSource, object, updateConfig } from "./config.ts";
import { readHookRegistrations } from "./hooks.ts";

export interface InstallOptions {
  home: string;
  repo?: string;
  check?: boolean;
}

function stat(path: string): Deno.FileInfo | undefined {
  try {
    return Deno.lstatSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

function textOrEmpty(path: string): string {
  try {
    return Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return "";
    throw new Error(`cannot read ${path}: ${error}`);
  }
}

function directory(path: string): void {
  const info = stat(path);
  if (info && !info.isDirectory) throw new Error(`refusing non-directory ${path}`);
}

/** The separate hooks.json remains untouched, but a second alert source must not be hidden. */
function checkOtherPermissionHooks(path: string): void {
  if (!stat(path)) return;
  let data: unknown;
  try {
    data = JSON.parse(Deno.readTextFileSync(path));
  } catch {
    throw new Error(`cannot inspect permission hooks in ${path}`);
  }
  if (!object(data) || (data.hooks !== undefined && !object(data.hooks))) {
    throw new Error(`cannot inspect permission hooks in ${path}`);
  }
  const event = object(data.hooks) ? data.hooks.PermissionRequest : undefined;
  if (event === undefined) return;
  if (!Array.isArray(event)) throw new Error(`cannot inspect permission hooks in ${path}`);
  for (const group of event) {
    if (!object(group) || !Array.isArray(group.hooks)) {
      throw new Error(`cannot inspect permission hooks in ${path}`);
    }
    for (const handler of group.hooks) {
      if (!object(handler) || typeof handler.command !== "string") {
        throw new Error(`cannot inspect permission hooks in ${path}`);
      }
      if (alertSource(handler.command)) {
        throw new Error(`conflicting Codex permission alert source in ${path}`);
      }
    }
  }
}

function writeFile(path: string, contents: string): void {
  Deno.mkdirSync(dirname(path), { recursive: true });
  const temporary = Deno.makeTempFileSync({ dir: dirname(path), prefix: ".install-codex-" });
  try {
    Deno.writeTextFileSync(temporary, contents);
    Deno.renameSync(temporary, path);
  } finally {
    if (stat(temporary)) Deno.removeSync(temporary);
  }
}

export function installCodex(options: InstallOptions): number {
  const home = resolve(options.home);
  // A worktree's .git is a file pointing into the canonical clone. Skill links
  // must survive disposal of the worktree, so default to that clone's skills.
  const sourceRepo = resolve(options.repo ?? fromFileUrl(new URL("../../", import.meta.url)));
  try {
    const registrations = readHookRegistrations(
      Deno.readTextFileSync(join(sourceRepo, "scripts/install-hooks.sh")),
      home,
    );
    const missingHooks: string[] = [];
    for (const entries of Object.values(registrations)) {
      for (const entry of entries) {
        const command = entry.hooks[0].command;
        // Script names were validated by readHookRegistrations.
        const name = command.slice(command.lastIndexOf("/") + 1, -1);
        const path = join(home, ".claude/hooks", name);
        try {
          const installed = Deno.statSync(path);
          if (!installed.isFile) throw new Error("not a file");
          if (name === "codex-permission-alert.sh") {
            const source = join(sourceRepo, "hooks", name);
            if (
              !((installed.mode ?? 0) & 0o111) ||
              Deno.readTextFileSync(path) !== Deno.readTextFileSync(source)
            ) {
              throw new Error("installed permission handler differs or is not executable");
            }
          }
        } catch {
          missingHooks.push(
            `missing hook ${path} or installed script changed; run scripts/install-hooks.sh first`,
          );
        }
      }
    }
    const alertPath = join(home, ".claude/hooks/agent-alert.sh");
    try {
      const alert = Deno.statSync(alertPath);
      if (
        !alert.isFile || !((alert.mode ?? 0) & 0o111) ||
        Deno.readTextFileSync(alertPath) !==
          Deno.readTextFileSync(join(sourceRepo, "scripts/agent-alert.sh"))
      ) throw new Error("installed alert sender differs or is not executable");
    } catch {
      missingHooks.push(
        `missing hook ${alertPath} or installed script changed; run scripts/install-hooks.sh first`,
      );
    }
    const rulesSource = join(sourceRepo, "codex/rules/web-jam-tools.rules");
    let rules: string;
    try {
      rules = Deno.readTextFileSync(rulesSource);
    } catch {
      throw new Error(`missing or unreadable rules file ${rulesSource}`);
    }
    const codex = join(home, ".codex");
    checkOtherPermissionHooks(join(codex, "hooks.json"));
    const configPath = join(codex, "config.toml");
    const rulesPath = join(codex, "rules/web-jam-tools.rules");
    for (const path of [codex, dirname(rulesPath), join(codex, "skills")]) directory(path);
    if (stat(configPath) && !stat(configPath)?.isFile) {
      throw new Error(`refusing non-regular config ${configPath}`);
    }
    if (stat(rulesPath)?.isDirectory) throw new Error(`refusing directory ${rulesPath}`);
    let config: ReturnType<typeof updateConfig>;
    try {
      config = updateConfig(textOrEmpty(configPath), registrations, home);
    } catch (error) {
      throw new Error(`refusing ${configPath}: ${error}`);
    }
    let canonical = sourceRepo;
    const gitFile = stat(join(sourceRepo, ".git"));
    if (gitFile?.isFile) {
      const gitdir = Deno.readTextFileSync(join(sourceRepo, ".git")).trim();
      if (!gitdir.startsWith("gitdir: ")) {
        throw new Error(`cannot resolve clone from ${sourceRepo}/.git`);
      }
      const metadata = resolve(sourceRepo, gitdir.slice(8));
      const common = Deno.readTextFileSync(join(metadata, "commondir")).trim();
      canonical = dirname(resolve(metadata, common));
    }
    const skills = [...Deno.readDirSync(join(sourceRepo, "skills"))]
      .filter((entry) => entry.isDirectory && entry.name !== ".system")
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => {
        const target = join(codex, "skills", entry.name);
        const source = join(canonical, "skills", entry.name);
        const info = stat(target);
        let matches = false;
        if (info?.isSymlink) {
          matches = resolve(dirname(target), Deno.readLinkSync(target)) === source;
        }
        return { target, source, matches, conflict: !!info && !matches };
      });
    const rulesMatch = stat(rulesPath)?.isFile && textOrEmpty(rulesPath) === rules;
    const drift = [...config.drift];
    if (!rulesMatch) drift.push(`rules file ${rulesPath}`);
    // One wording for a skipped skill, so --check and an install report it the same way.
    const skippedMessage = (target: string) =>
      `SKIPPED: ${target}: existing path is not the canonical skill link`;
    for (const skill of skills) {
      if (!skill.matches && !skill.conflict) drift.push(`skill ${skill.target}`);
    }
    const conflicts = skills.filter((skill) => skill.conflict);
    if (options.check) {
      missingHooks.forEach((message) => console.error(`REFUSED: ${message}`));
      drift.forEach((item) => console.error(`DRIFT: ${item}`));
      conflicts.forEach((skill) => console.error(skippedMessage(skill.target)));
      const behind = drift.length || missingHooks.length || conflicts.length;
      if (!behind) console.log("Codex installation is current (no changes)");
      return behind ? 1 : 0;
    }
    // All safety-set validation and reads precede the first filesystem write.
    if (missingHooks.length) throw new Error(missingHooks.join("\n"));
    // The rules file goes first: config.toml carries the full-access sandbox setting, so it is
    // never in place without the rules beside it when a write fails part-way.
    if (!rulesMatch) writeFile(rulesPath, rules);
    if (config.drift.length) writeFile(configPath, config.text);
    let skipped = false;
    for (const skill of skills) {
      if (skill.matches) continue;
      if (skill.conflict) {
        console.error(skippedMessage(skill.target));
        skipped = true;
        continue;
      }
      try {
        Deno.mkdirSync(dirname(skill.target), { recursive: true });
        Deno.symlinkSync(skill.source, skill.target);
      } catch (error) {
        console.error(`SKIPPED: ${skill.target}: ${error}`);
        skipped = true;
      }
    }
    console.log(
      drift.length ? "Codex installation updated" : "Codex installation is current (no changes)",
    );
    return skipped ? 1 : 0;
  } catch (error) {
    console.error(`REFUSED: ${error instanceof Error ? error.message : error}`);
    return 1;
  }
}
