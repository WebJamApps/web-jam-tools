/** GitHub field definitions shared by issue creation and priority checks. */
export const PRIORITY_FIELD_ID = 3909188;
export const PRIORITY_MAP: Record<string, { id: number; node_id: string; name: string }> = {
  urgent: { id: 6835640, node_id: "IFSSO_kgDOAGhNuA", name: "Urgent" },
  high: { id: 6835641, node_id: "IFSSO_kgDOAGhNuQ", name: "High" },
  medium: { id: 6835642, node_id: "IFSSO_kgDOAGhNug", name: "Medium" },
  low: { id: 6835643, node_id: "IFSSO_kgDOAGhNuw", name: "Low" },
};

const variable = "WJT_MAX_URGENT_EPICS";
export const DEFAULT_URGENT_EPIC_LIMIT = 1;

/** One local setting for all worktrees. Never source the file or load other variables. */
export function urgentEpicLimit(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
  read: (path: string) => string = (path) => Deno.readTextFileSync(path),
): number {
  let value = env(variable);
  if (value === undefined) {
    const home = env("HOME");
    if (!home) return DEFAULT_URGENT_EPIC_LIMIT;
    const path = `${home}/.config/web-jam-tools/priority.env`;
    let contents: string;
    try {
      contents = read(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return DEFAULT_URGENT_EPIC_LIMIT;
      throw error;
    }
    const lines = contents.split(/\r?\n/).map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    if (lines.length !== 1 || !lines[0].startsWith(variable + "=")) {
      throw new Error(`Expected one ${variable}=<positive integer> in ${path}`);
    }
    value = lines[0].slice(variable.length + 1);
  }
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${variable} must be a positive safe integer`);
  }
  return Number(value);
}

export function countsTowardEpicLimit(labels: readonly string[]): boolean {
  return !labels.some((label) => label.toLowerCase() === "needs design");
}
