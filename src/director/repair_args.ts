/** Exact Director repair selector. No worker can supply or claim the human's confirmation. */
import type { RepairTarget } from "./repair_authority.ts";
export interface DirectorRepairArgs {
  runId: string;
  assignment: string;
  handoffId: string;
  target: string;
  repoDir: string;
}

export function repairTargetFromArgs(selector: DirectorRepairArgs): RepairTarget {
  const split = (value: string) => {
    const index = value.lastIndexOf("#");
    return { repository: value.slice(0, index), number: Number(value.slice(index + 1)) };
  };
  const assignment = split(selector.assignment);
  const target = split(selector.target);
  if (assignment.repository.toLowerCase() !== target.repository.toLowerCase()) {
    throw new Error("The assignment and pull request name different repositories");
  }
  return {
    repository: target.repository,
    assignmentNumber: assignment.number,
    pullRequest: target.number,
    handoffId: selector.handoffId,
  };
}

/** Accept each selector exactly once, with no implicit or guessed target. */
export function parseDirectorRepairArgs(args: string[]): DirectorRepairArgs {
  const names = ["--director-run", "--assignment", "--handoff", "--target", "--repo-dir"] as const;
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!names.includes(flag as typeof names[number]) || values[flag] !== undefined) {
      throw new Error(`Unsupported or repeated Director repair argument: ${flag}`);
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    values[flag] = value;
  }
  if (names.some((name) => !values[name])) {
    throw new Error("All Director repair selectors are required");
  }
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/.test(values["--assignment"]) ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/.test(values["--target"])
  ) {
    throw new Error("Assignment and target must name exact Owner/Repo#number values");
  }
  if (
    [values["--assignment"], values["--target"]].some((value) =>
      !Number.isSafeInteger(Number(value.slice(value.lastIndexOf("#") + 1)))
    )
  ) {
    throw new Error("Assignment and pull request numbers must be safe integers");
  }
  if (
    [values["--assignment"], values["--target"]].some((value) =>
      value.slice(0, value.lastIndexOf("#")).split("/").some((part) =>
        part === "." || part === ".."
      )
    )
  ) throw new Error("Repository names cannot be path traversal components");
  return {
    runId: values["--director-run"],
    assignment: values["--assignment"],
    handoffId: values["--handoff"],
    target: values["--target"],
    repoDir: values["--repo-dir"],
  };
}

export interface DirectorPushArgs {
  selector: DirectorRepairArgs;
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
  checksFile: string;
  fixComment: string;
  forceWithLease: boolean;
}

/** A Director push requires the prepared commits and check results, with no refspec override. */
export function parseDirectorPushArgs(
  args: string[],
  repoDir: string | undefined,
): DirectorPushArgs {
  if (!repoDir) throw new Error("Director push requires an explicit --repo-dir");
  const selectors: string[] = ["--repo-dir", repoDir];
  const selectorNames = ["--director-run", "--assignment", "--handoff", "--target"];
  const valueNames = [
    "--expected-local",
    "--expected-remote",
    "--expected-base",
    "--checks-file",
    "--fix-comment",
  ];
  const values: Record<string, string> = {};
  let forceWithLease = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--force-with-lease" && !forceWithLease) {
      forceWithLease = true;
      continue;
    }
    if (!selectorNames.includes(flag) && !valueNames.includes(flag)) {
      throw new Error(`Unsupported Director push argument: ${flag}`);
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    if (selectorNames.includes(flag)) selectors.push(flag, value);
    else {
      if (values[flag] !== undefined) throw new Error(`${flag} was repeated`);
      values[flag] = value;
    }
  }
  if (valueNames.some((name) => !values[name])) {
    throw new Error("Prepared commits, checks and a fix comment are required");
  }
  return {
    selector: parseDirectorRepairArgs(selectors),
    localCommit: values["--expected-local"],
    remoteCommit: values["--expected-remote"],
    baseCommit: values["--expected-base"],
    checksFile: values["--checks-file"],
    fixComment: values["--fix-comment"],
    forceWithLease,
  };
}
