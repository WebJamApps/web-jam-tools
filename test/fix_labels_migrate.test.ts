// fix_labels_migrate.test.ts — web-jam-tools#2396
//
// Tests for src/fix-labels/migrate.ts covering "Replacing the Hydrogen label":
//   - All eight schema repositories
//   - Pagination and moving queues (new issue between pages)
//   - Mixed labels (unrelated labels like Josh/Blocked/Fable preserved;
//     half-migrated Hydrogen+Helium cleaned up; conflicting model labels held)
//   - Closure before editing and reopen across runs / before retirement
//   - Active owners (assignees and Workflow Status In progress / In review)
//   - Interrupted writes (both unapplied and already-applied on GitHub, plus changed owner)
//   - Missing / mismatched / eventually-consistent readback
//   - Partially completed repository and idempotent second executions
//   - Zero changes to PRs or closed issue bodies/states
//   - Retired label filter never broadening into an unfiltered queue
//   - CLI --help and subprocess execution of every runbook command against a fake `gh` service

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import {
  allRepos,
  type CommandResult,
  type CommandRunner,
  loadSchema,
} from "../src/fix-labels/diff.ts";
import {
  computeExpectedLabels,
  main,
  parseMigrateArgs,
  runCreate,
  runPreview,
  runRetire,
  runTransfer,
  sameLabelSet,
} from "../src/fix-labels/migrate.ts";

const LABELS_YAML_PATH = new URL("../skills/fix-labels/labels.yaml", import.meta.url).pathname;
const MIGRATE_SCRIPT_PATH = new URL("../src/fix-labels/migrate.ts", import.meta.url).pathname;
const NO_SLEEP = () => Promise.resolve();

interface FakeLabel {
  name: string;
  color: string;
  description: string;
}

interface FakeIssue {
  number: number;
  state: "open" | "closed";
  isPullRequest?: boolean;
  labels: string[];
  body: string;
  assignees?: string[];
  workflowStatus?: string;
}

interface FakeServiceHooks {
  onListPage?: (repo: string, page: number, service: FakeGitHubService) => void;
  onBeforeSingleRead?: (repo: string, num: number, service: FakeGitHubService) => void;
  onEditIssue?: (
    repo: string,
    num: number,
    removeLabels: string[],
    addLabels: string[],
    service: FakeGitHubService,
  ) => CommandResult | undefined;
  onReadBack?: (
    repo: string,
    num: number,
    readCountForIssue: number,
    service: FakeGitHubService,
  ) => CommandResult | undefined;
  onLabelDelete?: (
    repo: string,
    label: string,
    service: FakeGitHubService,
  ) => CommandResult | undefined;
  broadenFilterInRepo?: string;
}

class FakeGitHubService {
  labelsByRepo: Record<string, FakeLabel[]> = {};
  issuesByRepo: Record<string, FakeIssue[]> = {};
  editCalls: Array<{ repo: string; number: number; args: string[] }> = [];
  labelCreateCalls: Array<{ repo: string; name: string }> = [];
  labelEditCalls: Array<{ repo: string; name: string }> = [];
  labelDeleteCalls: Array<{ repo: string; name: string }> = [];
  readCounts = new Map<string, number>();
  hooks: FakeServiceHooks;

  constructor(repos: string[], hooks: FakeServiceHooks = {}) {
    this.hooks = hooks;
    for (const repo of repos) {
      this.labelsByRepo[repo] = [
        {
          name: "Hydrogen",
          color: "E67E22",
          description:
            "Shared-lane coding via agy: Gemini 4 Hydrogen (gemini-4-hydrogen-high), high effort",
        },
        {
          name: "Josh",
          color: "795548",
          description:
            "Manual step requiring Josh (credential creation, vendor dashboard action, or physical step)",
        },
        {
          name: "Blocked",
          color: "B60205",
          description:
            "Issue unworkable due to an external blocker (credential, vendor, asset, or non-GitHub prerequisite)",
        },
        {
          name: "Sol",
          color: "006B75",
          description: "Hardest coding work via Codex: GPT-6.2 Sol (gpt-6.2-sol), high effort",
        },
        {
          name: "Opus",
          color: "B392F0",
          description: "Top-tier architectural design",
        },
        {
          name: "Fable",
          color: "D93F0B",
          description:
            "Claude Fable 5.2 at high effort: top-tier reasoning and design, only for work Josh names",
        },
      ];
      this.issuesByRepo[repo] = [];
    }
  }

  addIssue(repo: string, issue: FakeIssue): void {
    this.issuesByRepo[repo].push({ ...issue, labels: [...issue.labels] });
  }

  getIssue(repo: string, number: number): FakeIssue | undefined {
    return this.issuesByRepo[repo]?.find((i) => i.number === number);
  }

  private toRestIssue(issue: FakeIssue): Record<string, unknown> {
    return {
      number: issue.number,
      state: issue.state,
      body: issue.body,
      labels: issue.labels.map((name) => ({ name })),
      assignees: (issue.assignees ?? []).map((login) => ({ login })),
      ...(issue.isPullRequest
        ? { pull_request: { url: `https://api.github.com/pulls/${issue.number}` } }
        : {}),
      ...(issue.workflowStatus
        ? {
          issue_field_values: [
            {
              issue_field_name: "Workflow Status",
              single_select_option: { name: issue.workflowStatus },
            },
          ],
        }
        : {}),
    };
  }

  runner: CommandRunner = (args: string[]): Promise<CommandResult> => {
    if (args[0] === "label" && args[1] === "list") {
      const repo = args[args.indexOf("--repo") + 1].split("/")[1];
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify(this.labelsByRepo[repo] ?? []),
        stderr: "",
      });
    }

    if (args[0] === "label" && args[1] === "create") {
      const repo = args[args.indexOf("--repo") + 1].split("/")[1];
      const name = args[4];
      const color = args[args.indexOf("--color") + 1];
      const description = args[args.indexOf("--description") + 1];
      this.labelCreateCalls.push({ repo, name });
      const list = this.labelsByRepo[repo];
      if (list.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "label already exists" });
      }
      list.push({ name, color, description });
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (args[0] === "label" && args[1] === "edit") {
      const repo = args[args.indexOf("--repo") + 1].split("/")[1];
      const name = args[4];
      const color = args[args.indexOf("--color") + 1];
      const description = args[args.indexOf("--description") + 1];
      this.labelEditCalls.push({ repo, name });
      const existing = this.labelsByRepo[repo].find((l) => l.name === name);
      if (!existing) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "label not found" });
      }
      existing.color = color;
      existing.description = description;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (args[0] === "label" && args[1] === "delete") {
      const repo = args[args.indexOf("--repo") + 1].split("/")[1];
      const name = args[4];
      this.labelDeleteCalls.push({ repo, name });
      if (this.hooks.onLabelDelete) {
        const custom = this.hooks.onLabelDelete(repo, name, this);
        if (custom) return Promise.resolve(custom);
      }
      const list = this.labelsByRepo[repo];
      const idx = list.findIndex((l) => l.name.toLowerCase() === name.toLowerCase());
      if (idx === -1) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "label not found" });
      }
      list.splice(idx, 1);
      // GitHub removes deleted labels from all issues & PRs without adding any other label or modifying bodies.
      for (const issue of this.issuesByRepo[repo]) {
        issue.labels = issue.labels.filter((l) => l.toLowerCase() !== name.toLowerCase());
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }

    if (args[0] === "issue" && args[1] === "edit") {
      const number = Number(args[2]);
      const repo = args[args.indexOf("--repo") + 1].split("/")[1];
      this.editCalls.push({ repo, number, args: [...args] });
      const removeLabels: string[] = [];
      const addLabels: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--remove-label") removeLabels.push(args[++i]);
        else if (args[i] === "--add-label") addLabels.push(args[++i]);
      }
      if (this.hooks.onEditIssue) {
        const custom = this.hooks.onEditIssue(repo, number, removeLabels, addLabels, this);
        if (custom) return Promise.resolve(custom);
      }
      const issue = this.getIssue(repo, number);
      if (!issue) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "issue not found" });
      }
      // Verify any added label exists in the repo (mirrors GitHub).
      for (const add of addLabels) {
        if (!this.labelsByRepo[repo].some((l) => l.name.toLowerCase() === add.toLowerCase())) {
          return Promise.resolve({ code: 1, stdout: "", stderr: `label "${add}" not found` });
        }
      }
      const removeSet = new Set(removeLabels.map((l) => l.toLowerCase()));
      issue.labels = issue.labels.filter((l) => !removeSet.has(l.toLowerCase()));
      for (const add of addLabels) {
        if (!issue.labels.some((l) => l.toLowerCase() === add.toLowerCase())) {
          issue.labels.push(add);
        }
      }
      return Promise.resolve({
        code: 0,
        stdout: `https://github.com/WebJamApps/${repo}/issues/${number}\n`,
        stderr: "",
      });
    }

    if (args[0] === "api") {
      const endpoint = args[1];
      const listMatch = endpoint.match(/^repos\/WebJamApps\/([^/]+)\/issues\?(.*)$/);
      if (listMatch) {
        const repo = listMatch[1];
        const params = new URLSearchParams(listMatch[2]);
        const state = params.get("state") ?? "open";
        const label = params.get("labels") ?? "";
        const perPage = Number(params.get("per_page") ?? "100");
        const page = Number(params.get("page") ?? "1");

        this.hooks.onListPage?.(repo, page, this);

        const all = (this.issuesByRepo[repo] ?? []).filter((issue) => {
          if (state !== "all" && issue.state !== state) return false;
          if (this.hooks.broadenFilterInRepo === repo) return true;
          if (!label) return true;
          return issue.labels.some((l) => l.toLowerCase() === label.toLowerCase());
        }).sort((a, b) => a.number - b.number);

        const start = (page - 1) * perPage;
        const slice = all.slice(start, start + perPage);
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify(slice.map((i) => this.toRestIssue(i))),
          stderr: "",
        });
      }

      const singleMatch = endpoint.match(/^repos\/WebJamApps\/([^/]+)\/issues\/(\d+)$/);
      if (singleMatch) {
        const repo = singleMatch[1];
        const number = Number(singleMatch[2]);
        this.hooks.onBeforeSingleRead?.(repo, number, this);
        const readKey = `${repo}#${number}`;
        const nextCount = (this.readCounts.get(readKey) ?? 0) + 1;
        this.readCounts.set(readKey, nextCount);
        if (this.hooks.onReadBack) {
          const custom = this.hooks.onReadBack(repo, number, nextCount, this);
          if (custom) return Promise.resolve(custom);
        }
        const issue = this.getIssue(repo, number);
        if (!issue) {
          return Promise.resolve({ code: 1, stdout: "", stderr: "Not Found (HTTP 404)" });
        }
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify(this.toRestIssue(issue)),
          stderr: "",
        });
      }
    }

    return Promise.resolve({
      code: 1,
      stdout: "",
      stderr: `fake gh: unsupported args: ${args.join(" ")}`,
    });
  };
}

async function withConsole(
  fn: () => Promise<number>,
): Promise<{ code: number; logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) => errors.push(parts.map(String).join(" "));
  try {
    const code = await fn();
    return { code, logs, errors };
  } finally {
    console.log = origLog;
    console.error = origError;
  }
}

Deno.test("pure helpers: sameLabelSet and computeExpectedLabels preserve unrelated labels", () => {
  assertEquals(sameLabelSet(["Helium", "Josh"], ["josh", "HELIUM"]), true);
  assertEquals(sameLabelSet(["Helium", "Josh"], ["Helium"]), false);
  assertEquals(
    computeExpectedLabels(["Hydrogen", "Josh", "Blocked"], "Hydrogen", "Helium"),
    ["Josh", "Blocked", "Helium"],
  );
  assertEquals(
    computeExpectedLabels(["Hydrogen", "Helium", "Josh"], "Hydrogen", "Helium"),
    ["Helium", "Josh"],
  );
});

Deno.test("parseMigrateArgs: validates subcommands, flags, and --coordinate format", () => {
  const parsed = parseMigrateArgs([
    "transfer",
    "--from",
    "Hydrogen",
    "--to=Helium",
    "--repo",
    "web-jam-tools",
    "--state",
    "/tmp/state.json",
    "--coordinate",
    "web-jam-tools#42",
    "--json",
  ]);
  assertEquals(parsed.subcommand, "transfer");
  assertEquals(parsed.from, "Hydrogen");
  assertEquals(parsed.to, "Helium");
  assertEquals(parsed.repos, ["web-jam-tools"]);
  assertEquals(parsed.statePath, "/tmp/state.json");
  assertEquals(parsed.coordinated.has("web-jam-tools#42"), true);
  assertEquals(parsed.json, true);

  for (
    const badArgs of [
      ["bogus"],
      ["preview", "--unknown"],
      ["preview", "--from"],
      ["preview", "--from="],
      ["transfer", "--coordinate", "bad-ref"],
      ["transfer", "--coordinate", "web-jam-tools#0"],
      ["preview", "extra-pos"],
    ]
  ) {
    let threw = false;
    try {
      parseMigrateArgs(badArgs);
    } catch {
      threw = true;
    }
    assert(threw, `expected parseMigrateArgs(${JSON.stringify(badArgs)}) to throw`);
  }
});

Deno.test("CLI help: top-level and every subcommand print help and exit 0", async () => {
  for (
    const args of [
      ["--help"],
      ["-h"],
      ["preview", "--help"],
      ["create", "--help"],
      ["transfer", "--help"],
      ["retire", "--help"],
    ]
  ) {
    const res = await withConsole(() => main(args));
    assertEquals(res.code, 0, `expected exit 0 for ${args.join(" ")}`);
    assertEquals(res.errors, []);
    assertStringIncludes(res.logs.join("\n"), "Usage: deno task fix-labels:migrate");
  }
});

Deno.test("eight repositories end-to-end: preview, create, paginated transfer, mixed labels, PR/closed preservation, retire, and idempotent second run", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  const repos = allRepos(schema);
  assertEquals(repos.length, 8);

  const service = new FakeGitHubService(repos);
  // Populate web-jam-tools with 5 open issues (exceeds pageSize=2 -> 3 pages), mixed labels,
  // half-migrated label, open PR, closed PR, and closed issue with signature body.
  service.addIssue("web-jam-tools", {
    number: 101,
    state: "open",
    labels: ["Hydrogen"],
    body: "Open issue 101\n\n🤖 Authored by agy — Gemini Hydrogen",
  });
  service.addIssue("web-jam-tools", {
    number: 102,
    state: "open",
    labels: ["Hydrogen", "Josh", "Blocked"],
    body: "Open personnel step 102",
  });
  service.addIssue("web-jam-tools", {
    number: 103,
    state: "open",
    labels: ["Hydrogen", "Fable"],
    body: "Open Fable issue 103",
  });
  service.addIssue("web-jam-tools", {
    number: 104,
    state: "open",
    labels: ["Hydrogen", "Needs Design"],
    body: "Open design issue 104",
  });
  service.addIssue("web-jam-tools", {
    number: 105,
    state: "open",
    labels: ["Hydrogen"],
    body: "Open issue 105",
  });
  // Open PR & merged PR carrying Hydrogen — must NEVER be edited or receive Helium.
  service.addIssue("web-jam-tools", {
    number: 201,
    state: "open",
    isPullRequest: true,
    labels: ["Hydrogen"],
    body: "Open PR 201\n\n🤖 Work by agy — Gemini Hydrogen",
  });
  service.addIssue("web-jam-tools", {
    number: 202,
    state: "closed",
    isPullRequest: true,
    labels: ["Hydrogen"],
    body: "Merged PR 202\n\n🤖 Work by agy — Gemini Hydrogen",
  });
  // Closed issue carrying Hydrogen — body/state untouched; loses Hydrogen on retire without Helium.
  const closedBody = "Closed issue 301\n\n🤖 Authored by agy — Gemini Hydrogen";
  service.addIssue("web-jam-tools", {
    number: 301,
    state: "closed",
    labels: ["Hydrogen", "Josh"],
    body: closedBody,
  });
  // Other repos: JaMmusic has 2 open issues, web-jam-back has 1, remaining 5 repos have 0 open issues.
  service.addIssue("JaMmusic", { number: 11, state: "open", labels: ["Hydrogen"], body: "JaM 11" });
  service.addIssue("JaMmusic", {
    number: 12,
    state: "open",
    labels: ["Hydrogen", "Josh"],
    body: "JaM 12",
  });
  service.addIssue("web-jam-back", {
    number: 21,
    state: "open",
    labels: ["Hydrogen"],
    body: "Back 21",
  });
  service.addIssue("CollegeLutheran", {
    number: 31,
    state: "closed",
    isPullRequest: true,
    labels: ["Hydrogen"],
    body: "CL closed PR 31",
  });

  const statePath = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.remove(statePath); // start from absent file
  const deps = { runner: service.runner, sleep: NO_SLEEP, pageSize: 2 };

  try {
    // 1. Preview across all 8 repos — strictly read-only.
    const preview1 = await runPreview(schema, parseMigrateArgs(["preview"]), deps);
    assertEquals(preview1.ok, true);
    assertEquals(preview1.repos.length, 8);
    const wjtPreview = preview1.repos.find((r) => r.repo === "web-jam-tools")!;
    assertEquals(wjtPreview.fromPresent, true);
    assertEquals(wjtPreview.toStatus, "missing");
    assertEquals(wjtPreview.openIssueCount, 5);
    assertEquals(wjtPreview.ignoredPrNumbers, [201]);
    assertEquals(service.editCalls.length, 0);
    assertEquals(service.labelCreateCalls.length, 0);

    // Transfer before create must fail closed (missing Helium target label).
    const blockedTransfer = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--repo", "web-jam-tools"]),
      deps,
    );
    assertEquals(blockedTransfer.ok, false);
    assertEquals(blockedTransfer.repos[0].status, "blocked");
    assertStringIncludes(blockedTransfer.repos[0].error ?? "", "run create first");

    // 2. Create Helium across all 8 repos, keeping Hydrogen intact.
    const create1 = await runCreate(schema, parseMigrateArgs(["create"]), deps);
    assertEquals(create1.ok, true);
    assertEquals(create1.repos.length, 8);
    assert(create1.repos.every((r) => r.status === "created" && r.fromPresent === true));
    assertEquals(service.labelCreateCalls.length, 8);
    assertEquals(service.labelDeleteCalls.length, 0);

    // Second create is idempotent (already-canonical, 0 new calls).
    const create2 = await runCreate(schema, parseMigrateArgs(["create"]), deps);
    assertEquals(create2.ok, true);
    assert(create2.repos.every((r) => r.status === "already-canonical"));
    assertEquals(service.labelCreateCalls.length, 8);

    // Retire before transfer MUST refuse repos with open Hydrogen issues!
    await Deno.writeTextFile(
      statePath,
      JSON.stringify({
        version: 1,
        from: "Hydrogen",
        to: "Helium",
        issues: {},
        retiredRepos: {},
      }),
    );
    const earlyRetire = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "web-jam-tools", "--state", statePath]),
      deps,
    );
    assertEquals(earlyRetire.ok, false);
    assertEquals(earlyRetire.repos[0].status, "blocked-open-issues");
    assertEquals(earlyRetire.repos[0].remainingOpenIssues, [101, 102, 103, 104, 105]);
    assertEquals(service.labelDeleteCalls.length, 0);

    // 3. Transfer open assignments across all 8 repos.
    const transfer1 = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--state", statePath]),
      deps,
    );
    assertEquals(transfer1.ok, true);
    const wjtTransfer = transfer1.repos.find((r) => r.repo === "web-jam-tools")!;
    assertEquals(wjtTransfer.verified, [101, 102, 103, 104, 105]);
    assertEquals(wjtTransfer.remainingOpenCount, 0);

    // Verify mixed labels preserved verbatim and PRs/closed issues completely untouched!
    assertEquals(
      sameLabelSet(service.getIssue("web-jam-tools", 102)!.labels, ["Josh", "Blocked", "Helium"]),
      true,
    );
    assertEquals(
      sameLabelSet(service.getIssue("web-jam-tools", 103)!.labels, ["Fable", "Helium"]),
      true,
    );
    assertEquals(
      sameLabelSet(service.getIssue("web-jam-tools", 104)!.labels, ["Needs Design", "Helium"]),
      true,
    );
    assertEquals(service.getIssue("web-jam-tools", 201)!.labels, ["Hydrogen"]);
    assertEquals(service.getIssue("web-jam-tools", 202)!.labels, ["Hydrogen"]);
    assertEquals(service.getIssue("web-jam-tools", 301)!.labels, ["Hydrogen", "Josh"]);
    assertEquals(service.getIssue("web-jam-tools", 301)!.body, closedBody);
    assertEquals(
      service.editCalls.some((c) => c.number === 201 || c.number === 202 || c.number === 301),
      false,
    );
    const editsAfterRun1 = service.editCalls.length;
    assertEquals(editsAfterRun1, 8); // 5 + 2 + 1 open issues

    // Second execution of transfer repeats ZERO verified changes.
    const transfer2 = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--state", statePath]),
      deps,
    );
    assertEquals(transfer2.ok, true);
    assertEquals(service.editCalls.length, editsAfterRun1);

    // 4. Retire Hydrogen across all 8 repos and verify absence + untouched closed bodies/PRs.
    const retire1 = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--state", statePath]),
      deps,
    );
    assertEquals(retire1.ok, true);
    assert(retire1.repos.every((r) => r.status === "retired"));
    assertEquals(service.labelDeleteCalls.length, 8);

    // Closed issues and PRs lost Hydrogen WITHOUT receiving Helium, and bodies/states stay intact.
    assertEquals(service.getIssue("web-jam-tools", 201)!.labels, []);
    assertEquals(service.getIssue("web-jam-tools", 202)!.labels, []);
    assertEquals(service.getIssue("web-jam-tools", 301)!.labels, ["Josh"]);
    assertEquals(service.getIssue("web-jam-tools", 301)!.body, closedBody);
    assertEquals(service.getIssue("web-jam-tools", 301)!.state, "closed");
    assertEquals(service.getIssue("CollegeLutheran", 31)!.labels, []);

    // Second execution of retire is idempotent (already-retired, 0 new deletes).
    const retire2 = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--state", statePath]),
      deps,
    );
    assertEquals(retire2.ok, true);
    assert(retire2.repos.every((r) => r.status === "already-retired"));
    assertEquals(service.labelDeleteCalls.length, 8);

    // Preview after retirement returns 0 open issues across all 8 repos (never broadens!).
    const previewAfter = await runPreview(schema, parseMigrateArgs(["preview"]), deps);
    assertEquals(previewAfter.ok, true);
    assert(
      previewAfter.repos.every((r) =>
        r.fromPresent === false && r.toStatus === "canonical" && r.openIssueCount === 0
      ),
    );
  } finally {
    await Deno.remove(statePath).catch(() => {});
  }
});

Deno.test("moving queue & new issue between pages: convergence rescan catches newly added issue", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  let injectedNewIssue = false;
  const service = new FakeGitHubService(allRepos(schema), {
    onListPage: (repo, page, svc) => {
      if (repo === "JaMmusic" && page === 2 && !injectedNewIssue) {
        injectedNewIssue = true;
        // Simulate an older issue #1 being newly labeled Hydrogen while page 2 is being fetched.
        svc.addIssue("JaMmusic", {
          number: 1,
          state: "open",
          labels: ["Hydrogen"],
          body: "Late arrival #1",
        });
      }
    },
  });
  service.addIssue("JaMmusic", { number: 10, state: "open", labels: ["Hydrogen"], body: "10" });
  service.addIssue("JaMmusic", { number: 20, state: "open", labels: ["Hydrogen"], body: "20" });
  service.addIssue("JaMmusic", { number: 30, state: "open", labels: ["Hydrogen"], body: "30" });

  const deps = { runner: service.runner, sleep: NO_SLEEP, pageSize: 2 };
  await runCreate(schema, parseMigrateArgs(["create", "--repo", "JaMmusic"]), deps);
  const transfer = await runTransfer(
    schema,
    parseMigrateArgs(["transfer", "--repo", "JaMmusic"]),
    deps,
  );
  assertEquals(transfer.ok, true);
  assertEquals(transfer.repos[0].verified.sort((a, b) => a - b), [1, 10, 20, 30]);
  assertEquals(transfer.repos[0].remainingOpenCount, 0);
});

Deno.test("closure before editing and reopen before retry/retire: never relabels closed issue, migrates once reopened", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  let closedOnRead = false;
  const service = new FakeGitHubService(allRepos(schema), {
    onBeforeSingleRead: (repo, num, svc) => {
      if (repo === "web-jam-back" && num === 50 && !closedOnRead) {
        closedOnRead = true;
        svc.getIssue("web-jam-back", 50)!.state = "closed";
      }
    },
  });
  service.addIssue("web-jam-back", {
    number: 50,
    state: "open",
    labels: ["Hydrogen", "Josh"],
    body: "Closed mid-flight body",
  });
  service.addIssue("web-jam-back", {
    number: 51,
    state: "open",
    labels: ["Hydrogen"],
    body: "Normal open issue",
  });

  const statePath = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.remove(statePath);
  const deps = { runner: service.runner, sleep: NO_SLEEP };

  try {
    await runCreate(schema, parseMigrateArgs(["create", "--repo", "web-jam-back"]), deps);
    const t1 = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--repo", "web-jam-back", "--state", statePath]),
      deps,
    );
    assertEquals(t1.ok, true);
    assertEquals(t1.repos[0].skippedClosed, [50]);
    assertEquals(t1.repos[0].verified, [51]);
    // Issue #50 was closed before edit -> untouched!
    assertEquals(service.getIssue("web-jam-back", 50)!.labels, ["Hydrogen", "Josh"]);
    assertEquals(service.getIssue("web-jam-back", 50)!.body, "Closed mid-flight body");
    assertEquals(service.editCalls.some((c) => c.number === 50), false);

    // Now reopen #50 before retiring: retire MUST refuse!
    service.getIssue("web-jam-back", 50)!.state = "open";
    const blockedRetire = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "web-jam-back", "--state", statePath]),
      deps,
    );
    assertEquals(blockedRetire.ok, false);
    assertEquals(blockedRetire.repos[0].status, "blocked-open-issues");
    assertEquals(blockedRetire.repos[0].remainingOpenIssues, [50]);

    // Second transfer catches reopened #50, migrates it, and does not repeat #51!
    const t2 = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--repo", "web-jam-back", "--state", statePath]),
      deps,
    );
    assertEquals(t2.ok, true);
    assertEquals(t2.repos[0].verified, [50]);
    assertEquals(service.editCalls.filter((c) => c.number === 51).length, 1);
    assertEquals(
      sameLabelSet(service.getIssue("web-jam-back", 50)!.labels, ["Josh", "Helium"]),
      true,
    );

    // Now retire succeeds!
    const okRetire = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "web-jam-back", "--state", statePath]),
      deps,
    );
    assertEquals(okRetire.ok, true);
    assertEquals(okRetire.repos[0].status, "retired");
  } finally {
    await Deno.remove(statePath).catch(() => {});
  }
});

Deno.test("active owner and conflicting mixed model labels: held until coordinated, then transferred cleanly", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  const service = new FakeGitHubService(allRepos(schema));
  service.addIssue("JaMmusic", {
    number: 60,
    state: "open",
    labels: ["Hydrogen"],
    body: "Assigned issue",
    assignees: ["joshua"],
  });
  service.addIssue("JaMmusic", {
    number: 61,
    state: "open",
    labels: ["Hydrogen"],
    body: "In progress issue",
    workflowStatus: "In progress",
  });
  service.addIssue("JaMmusic", {
    number: 62,
    state: "open",
    labels: ["Hydrogen", "Sol"],
    body: "Mixed model issue",
  });

  const statePath = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.remove(statePath);
  const deps = { runner: service.runner, sleep: NO_SLEEP };

  try {
    await runCreate(schema, parseMigrateArgs(["create", "--repo", "JaMmusic"]), deps);
    const t1 = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--repo", "JaMmusic", "--state", statePath]),
      deps,
    );
    assertEquals(t1.ok, false);
    assertEquals(t1.repos[0].status, "blocked");
    assertEquals(t1.repos[0].heldActiveOwner.map((h) => h.number), [60, 61]);
    assertEquals(t1.repos[0].heldMixedModel.map((h) => h.number), [62]);
    assertEquals(service.editCalls.length, 0);

    // Retire refuses while held open issues still carry Hydrogen.
    const rBlocked = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "JaMmusic", "--state", statePath]),
      deps,
    );
    assertEquals(rBlocked.ok, false);
    assertEquals(rBlocked.repos[0].status, "blocked-open-issues");

    // Owner finishes #61; Josh coordinates #60 and #62 explicitly.
    service.getIssue("JaMmusic", 61)!.workflowStatus = "Ready";
    const t2 = await runTransfer(
      schema,
      parseMigrateArgs([
        "transfer",
        "--repo",
        "JaMmusic",
        "--state",
        statePath,
        "--coordinate",
        "JaMmusic#60",
        "--coordinate",
        "JaMmusic#62",
      ]),
      deps,
    );
    assertEquals(t2.ok, true);
    assertEquals(t2.repos[0].verified.sort((a, b) => a - b), [60, 61, 62]);
    assertEquals(sameLabelSet(service.getIssue("JaMmusic", 62)!.labels, ["Sol", "Helium"]), true);
  } finally {
    await Deno.remove(statePath).catch(() => {});
  }
});

Deno.test("interrupted write, missing readback, half-migrated label, changed assignment, and partial repo recovery", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  let failWrite70 = true;
  let failAfterApply71 = true;
  let failReadback72 = true;
  let staleReadback73Count = 0;

  const service = new FakeGitHubService(allRepos(schema), {
    onEditIssue: (repo, num, removeLabels, addLabels, svc) => {
      if (repo === "web-jam-tools" && num === 70 && failWrite70) {
        failWrite70 = false;
        // Write fails BEFORE applying on GitHub.
        return { code: 1, stdout: "", stderr: "HTTP 500 internal error" };
      }
      if (repo === "web-jam-tools" && num === 71 && failAfterApply71) {
        failAfterApply71 = false;
        // Simulate interrupted write that ACTUALLY landed on GitHub before connection dropped!
        const issue = svc.getIssue(repo, num)!;
        issue.labels = issue.labels.filter((l) => !removeLabels.includes(l));
        for (const a of addLabels) issue.labels.push(a);
        return { code: 1, stdout: "", stderr: "HTTP 502 bad gateway" };
      }
      return undefined;
    },
    onReadBack: (repo, num, readCount) => {
      if (repo === "web-jam-tools" && num === 72 && failReadback72 && readCount >= 2) {
        // Pre-edit read is readCount=1; post-edit readback is readCount>=2 -> unreadable!
        return { code: 1, stdout: "", stderr: "HTTP 503 service unavailable" };
      }
      if (repo === "web-jam-tools" && num === 73 && readCount === 2 && staleReadback73Count === 0) {
        staleReadback73Count++;
        // First read-back lags and still shows Hydrogen; second read-back returns updated Helium!
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 73,
            state: "open",
            labels: [{ name: "Hydrogen" }],
            assignees: [],
          }),
          stderr: "",
        };
      }
      return undefined;
    },
  });

  service.addIssue("web-jam-tools", {
    number: 70,
    state: "open",
    labels: ["Hydrogen", "Josh"],
    body: "70",
  });
  service.addIssue("web-jam-tools", {
    number: 71,
    state: "open",
    labels: ["Hydrogen"],
    body: "71",
  });
  service.addIssue("web-jam-tools", {
    number: 72,
    state: "open",
    labels: ["Hydrogen"],
    body: "72",
  });
  service.addIssue("web-jam-tools", {
    number: 73,
    state: "open",
    labels: ["Hydrogen"],
    body: "73",
  });
  service.addIssue("web-jam-tools", {
    number: 74,
    state: "open",
    labels: ["Hydrogen", "Helium", "Josh"],
    body: "Half-migrated 74",
  });

  const statePath = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.remove(statePath);
  const deps = { runner: service.runner, sleep: NO_SLEEP };

  try {
    await runCreate(schema, parseMigrateArgs(["create", "--repo", "web-jam-tools"]), deps);
    const t1 = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--repo", "web-jam-tools", "--state", statePath]),
      deps,
    );
    assertEquals(t1.ok, false);
    assertEquals(t1.repos[0].status, "failed");
    assertEquals(t1.repos[0].verified, [73, 74]);
    assertEquals(t1.repos[0].failed.map((f) => [f.number, f.status]), [
      [70, "failed-write"],
      [71, "failed-write"],
      [72, "failed-readback"],
    ]);

    // Verify half-migrated #74 only passed --remove-label Hydrogen (no redundant --add-label Helium).
    const edit74 = service.editCalls.find((c) => c.number === 74)!;
    assertEquals(edit74.args.includes("--remove-label"), true);
    assertEquals(edit74.args.includes("--add-label"), false);
    assertEquals(
      sameLabelSet(service.getIssue("web-jam-tools", 74)!.labels, ["Helium", "Josh"]),
      true,
    );

    // Retire MUST refuse while #70 still has Hydrogen and #72 readback is broken!
    const rBlocked = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "web-jam-tools", "--state", statePath]),
      deps,
    );
    assertEquals(rBlocked.ok, false);
    assertEquals(rBlocked.repos[0].status, "blocked-open-issues");

    // Also test reconciliation when a tracked non-terminal issue was reassigned to Opus before retry:
    // Inject an in-progress record for #75 whose live label is already Opus (no Hydrogen/Helium).
    service.addIssue("web-jam-tools", { number: 75, state: "open", labels: ["Opus"], body: "75" });
    const rawState = JSON.parse(await Deno.readTextFile(statePath));
    rawState.issues["web-jam-tools#75"] = {
      repo: "web-jam-tools",
      number: 75,
      status: "in-progress",
      beforeLabels: ["Hydrogen"],
      expectedLabels: ["Helium"],
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    await Deno.writeTextFile(statePath, JSON.stringify(rawState, null, 2));

    // Recover readback for #72 and run second transfer execution!
    service.getIssue("web-jam-tools", 70)!.labels.push("Urgent");
    failReadback72 = false;
    const editsBeforeRun2 = service.editCalls.length;
    const t2 = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--repo", "web-jam-tools", "--state", statePath]),
      deps,
    );
    assertEquals(t2.ok, true);
    // #70 retried and verified; #71 and #72 reconciled as alreadyMigrated with ZERO duplicate writes;
    // #75 reconciled as skippedChanged (kept Opus, never given Helium); #73 and #74 skipped cleanly!
    assertEquals(t2.repos[0].verified, [70]);
    assertEquals(
      sameLabelSet(service.getIssue("web-jam-tools", 70)!.labels, ["Helium", "Josh", "Urgent"]),
      true,
    );
    assertEquals(t2.repos[0].alreadyMigrated.sort((a, b) => a - b), [71, 72]);
    assertEquals(t2.repos[0].skippedChanged, [75]);
    assertEquals(service.editCalls.length - editsBeforeRun2, 1); // ONLY #70 was edited in Run 2!
    assertEquals(service.getIssue("web-jam-tools", 75)!.labels, ["Opus"]);

    // Retire now succeeds!
    const rOk = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "web-jam-tools", "--state", statePath]),
      deps,
    );
    assertEquals(rOk.ok, true);
    assertEquals(rOk.repos[0].status, "retired");
  } finally {
    await Deno.remove(statePath).catch(() => {});
  }
});

Deno.test("a repository with nothing to move still writes the ledger retire needs", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  const service = new FakeGitHubService(allRepos(schema));
  const deps = { runner: service.runner, sleep: NO_SLEEP };
  const dir = await Deno.makeTempDir();
  const scoped = ["--repo", "JaMmusic", "--state", `${dir}/state.json`];
  try {
    await runCreate(schema, parseMigrateArgs(["create", "--repo", "JaMmusic"]), deps);
    const transfer = await runTransfer(schema, parseMigrateArgs(["transfer", ...scoped]), deps);
    assertEquals(transfer.ok, true);
    const retire = await runRetire(schema, parseMigrateArgs(["retire", ...scoped]), deps);
    assertEquals(retire.repos[0].status, "retired");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("labels added after an unconfirmed write do not strand the issue", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  let readbackDown = true;
  const service = new FakeGitHubService(allRepos(schema), {
    onReadBack: (_repo, _num, readCount) =>
      readbackDown && readCount >= 2 ? { code: 1, stdout: "", stderr: "HTTP 503" } : undefined,
  });
  for (const number of [5, 6]) {
    service.addIssue("JaMmusic", {
      number,
      state: "open",
      labels: ["Hydrogen", "Josh"],
      body: "",
    });
  }
  const deps = { runner: service.runner, sleep: NO_SLEEP };
  const dir = await Deno.makeTempDir();
  const scoped = ["--repo", "JaMmusic", "--state", `${dir}/state.json`];
  const transfer = () => runTransfer(schema, parseMigrateArgs(["transfer", ...scoped]), deps);
  const retire = () => runRetire(schema, parseMigrateArgs(["retire", ...scoped]), deps);
  try {
    await runCreate(schema, parseMigrateArgs(["create", "--repo", "JaMmusic"]), deps);
    assertEquals((await transfer()).ok, false);
    readbackDown = false;
    service.getIssue("JaMmusic", 5)!.labels.push("Urgent");
    // #6 gained a label but lost Josh, so it stays held.
    service.getIssue("JaMmusic", 6)!.labels = ["Helium", "Urgent"];

    const retry = await transfer();
    assertEquals(retry.repos[0].alreadyMigrated, [5]);
    assertEquals(retry.repos[0].failed.map((f) => f.number), [6]);
    assertEquals((await retire()).repos[0].status, "blocked-unreconciled");

    service.getIssue("JaMmusic", 6)!.labels.push("Josh");
    assertEquals((await retire()).repos[0].status, "retired");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a reassigned issue with an added label is still recognized", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  const service = new FakeGitHubService(allRepos(schema));
  service.addIssue("JaMmusic", {
    number: 7,
    state: "open",
    labels: ["Josh", "Opus", "Urgent"],
    body: "",
  });
  const deps = { runner: service.runner, sleep: NO_SLEEP };
  const dir = await Deno.makeTempDir();
  const statePath = `${dir}/state.json`;
  try {
    await runCreate(schema, parseMigrateArgs(["create", "--repo", "JaMmusic"]), deps);
    await Deno.writeTextFile(
      statePath,
      JSON.stringify({
        version: 1,
        from: "Hydrogen",
        to: "Helium",
        retiredRepos: {},
        issues: {
          "JaMmusic#7": {
            repo: "JaMmusic",
            number: 7,
            status: "in-progress",
            beforeLabels: ["Hydrogen", "Josh"],
            expectedLabels: ["Josh", "Helium"],
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
        },
      }),
    );
    const result = await runTransfer(
      schema,
      parseMigrateArgs(["transfer", "--repo", "JaMmusic", "--state", statePath]),
      deps,
    );
    assertEquals(result.repos[0].skippedChanged, [7]);
    assertEquals(service.editCalls.length, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("saved filter for retired label never broadens into an unfiltered queue", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  const service = new FakeGitHubService(allRepos(schema), {
    broadenFilterInRepo: "AppersonAuto",
  });
  service.addIssue("AppersonAuto", {
    number: 99,
    state: "open",
    labels: ["Opus"],
    body: "Unrelated Opus issue",
  });

  const res = await withConsole(() =>
    main(["preview", "--repo", "AppersonAuto"], { runner: service.runner, sleep: NO_SLEEP })
  );
  assertEquals(res.code, 1);
  assertStringIncludes(res.errors.join("\n"), "refusing broadened queue");
});

Deno.test("subprocess proof: every runbook migrate invocation works against --help and a fake gh service on PATH", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "fix-labels-migrate-e2e-" });
  const binDir = path.join(tempDir, "bin");
  const fakeDbPath = path.join(tempDir, "fake-gh-db.json");
  const statePath = path.join(tempDir, "migration-state.json");
  await Deno.mkdir(binDir, { recursive: true });

  const schema = await loadSchema(LABELS_YAML_PATH);
  const initialDb: {
    labels: Record<string, FakeLabel[]>;
    issues: Record<string, FakeIssue[]>;
  } = { labels: {}, issues: {} };
  for (const repo of allRepos(schema)) {
    initialDb.labels[repo] = [
      {
        name: "Hydrogen",
        color: "E67E22",
        description:
          "Shared-lane coding via agy: Gemini 4 Hydrogen (gemini-4-hydrogen-high), high effort",
      },
      {
        name: "Josh",
        color: "795548",
        description:
          "Manual step requiring Josh (credential creation, vendor dashboard action, or physical step)",
      },
    ];
    initialDb.issues[repo] = [];
  }
  initialDb.issues["web-jam-tools"].push(
    { number: 1, state: "open", labels: ["Hydrogen", "Josh"], body: "Open issue 1" },
    { number: 2, state: "closed", labels: ["Hydrogen"], body: "Closed body preserved" },
    {
      number: 3,
      state: "open",
      isPullRequest: true,
      labels: ["Hydrogen"],
      body: "PR body preserved",
    },
  );
  await Deno.writeTextFile(fakeDbPath, JSON.stringify(initialDb, null, 2));

  // Executable fake `gh` shim backed by Deno via a portable POSIX wrapper (no env -S dependency).
  const fakeGhTsPath = path.join(tempDir, "fake-gh.ts");
  const fakeGhScript = `const dbPath = ${JSON.stringify(fakeDbPath)};
const db = JSON.parse(await Deno.readTextFile(dbPath));
const args = Deno.args;
const save = () => Deno.writeTextFile(dbPath, JSON.stringify(db, null, 2));
const toRest = (i) => ({
  number: i.number,
  state: i.state,
  body: i.body,
  labels: i.labels.map((name) => ({ name })),
  assignees: [],
  ...(i.isPullRequest ? { pull_request: { url: "https://example.invalid/pr/" + i.number } } : {}),
});
if (args[0] === "label" && args[1] === "list") {
  const repo = args[args.indexOf("--repo") + 1].split("/")[1];
  console.log(JSON.stringify(db.labels[repo] ?? []));
  Deno.exit(0);
}
if (args[0] === "label" && args[1] === "create") {
  const repo = args[args.indexOf("--repo") + 1].split("/")[1];
  db.labels[repo].push({
    name: args[4],
    color: args[args.indexOf("--color") + 1],
    description: args[args.indexOf("--description") + 1],
  });
  await save();
  Deno.exit(0);
}
if (args[0] === "label" && args[1] === "delete") {
  const repo = args[args.indexOf("--repo") + 1].split("/")[1];
  const name = args[4].toLowerCase();
  db.labels[repo] = db.labels[repo].filter((l) => l.name.toLowerCase() !== name);
  for (const i of db.issues[repo]) {
    i.labels = i.labels.filter((l) => l.toLowerCase() !== name);
  }
  await save();
  Deno.exit(0);
}
if (args[0] === "issue" && args[1] === "edit") {
  const num = Number(args[2]);
  const repo = args[args.indexOf("--repo") + 1].split("/")[1];
  const issue = db.issues[repo].find((i) => i.number === num);
  const rem = [];
  const add = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--remove-label") rem.push(args[++i].toLowerCase());
    if (args[i] === "--add-label") add.push(args[++i]);
  }
  issue.labels = issue.labels.filter((l) => !rem.includes(l.toLowerCase()));
  for (const a of add) if (!issue.labels.includes(a)) issue.labels.push(a);
  await save();
  Deno.exit(0);
}
if (args[0] === "api") {
  const ep = args[1];
  const lm = ep.match(/^repos\\/WebJamApps\\/([^/]+)\\/issues\\?(.*)$/);
  if (lm) {
    const repo = lm[1];
    const p = new URLSearchParams(lm[2]);
    const st = p.get("state") ?? "open";
    const lbl = (p.get("labels") ?? "").toLowerCase();
    const list = (db.issues[repo] ?? []).filter((i) =>
      i.state === st && (!lbl || i.labels.some((l) => l.toLowerCase() === lbl))
    );
    console.log(JSON.stringify(list.map(toRest)));
    Deno.exit(0);
  }
  const sm = ep.match(/^repos\\/WebJamApps\\/([^/]+)\\/issues\\/(\\d+)$/);
  if (sm) {
    const issue = (db.issues[sm[1]] ?? []).find((i) => i.number === Number(sm[2]));
    if (!issue) { console.error("Not Found"); Deno.exit(1); }
    console.log(JSON.stringify(toRest(issue)));
    Deno.exit(0);
  }
}
console.error("unsupported fake gh args: " + args.join(" "));
Deno.exit(1);
`;
  await Deno.writeTextFile(fakeGhTsPath, fakeGhScript);
  const fakeGhPath = path.join(binDir, "gh");
  await Deno.writeTextFile(
    fakeGhPath,
    `#!/bin/sh\nexec "${Deno.execPath()}" run --no-prompt --allow-read="${fakeDbPath}" --allow-write="${fakeDbPath}" "${fakeGhTsPath}" "$@"\n`,
  );
  await Deno.chmod(fakeGhPath, 0o755);

  const runSubprocess = async (cliArgs: string[]) => {
    const env = {
      ...Deno.env.toObject(),
      PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
    };
    const cmd = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-prompt",
        "--allow-run=gh",
        `--allow-read=.,/tmp,${tempDir}`,
        `--allow-write=/tmp,${tempDir}`,
        MIGRATE_SCRIPT_PATH,
        ...cliArgs,
      ],
      env,
      stdout: "piped",
      stderr: "piped",
    });
    const out = await cmd.output();
    return {
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: new TextDecoder().decode(out.stderr),
    };
  };

  try {
    // 1. Prove help for every subcommand.
    for (
      const helpArgs of [
        ["--help"],
        ["preview", "--help"],
        ["create", "--help"],
        ["transfer", "--help"],
        ["retire", "--help"],
      ]
    ) {
      const h = await runSubprocess(helpArgs);
      assertEquals(h.code, 0);
      assertEquals(h.stderr, "");
      assertStringIncludes(h.stdout, "Usage: deno task fix-labels:migrate");
    }

    // 2. Prove every runbook invocation in order against the fake gh service.
    const rPreview1 = await runSubprocess(["preview", "--from", "Hydrogen", "--to", "Helium"]);
    assertEquals(rPreview1.code, 0, rPreview1.stderr);
    assertEquals(rPreview1.stderr, "");
    assertStringIncludes(rPreview1.stdout, "Total open issues carrying Hydrogen: 1");

    const rCreate = await runSubprocess(["create", "--from", "Hydrogen", "--to", "Helium"]);
    assertEquals(rCreate.code, 0, rCreate.stderr);
    assertEquals(rCreate.stderr, "");
    assertStringIncludes(rCreate.stdout, "web-jam-tools: created (Hydrogen: kept)");

    const rTransfer = await runSubprocess([
      "transfer",
      "--from",
      "Hydrogen",
      "--to",
      "Helium",
      "--state",
      statePath,
    ]);
    assertEquals(rTransfer.code, 0, rTransfer.stderr);
    assertEquals(rTransfer.stderr, "");
    assertStringIncludes(rTransfer.stdout, "web-jam-tools: ok (verified=1");

    const rPreview2 = await runSubprocess([
      "preview",
      "--from",
      "Hydrogen",
      "--to",
      "Helium",
      "--state",
      statePath,
    ]);
    assertEquals(rPreview2.code, 0, rPreview2.stderr);
    assertEquals(rPreview2.stderr, "");
    assertStringIncludes(rPreview2.stdout, "Total open issues carrying Hydrogen: 0");

    const rRetire = await runSubprocess([
      "retire",
      "--from",
      "Hydrogen",
      "--to",
      "Helium",
      "--state",
      statePath,
    ]);
    assertEquals(rRetire.code, 0, rRetire.stderr);
    assertEquals(rRetire.stderr, "");
    assertStringIncludes(rRetire.stdout, "web-jam-tools: retired");

    const rPreviewFinal = await runSubprocess(["preview", "--from", "Hydrogen", "--to", "Helium"]);
    assertEquals(rPreviewFinal.code, 0, rPreviewFinal.stderr);
    assertEquals(rPreviewFinal.stderr, "");
    assertStringIncludes(
      rPreviewFinal.stdout,
      "Hydrogen: absent, Helium: canonical, open issues: 0",
    );

    // Verify final fake DB state: open #1 has [Josh, Helium], closed #2 lost Hydrogen without Helium and kept body, PR #3 lost Hydrogen without Helium.
    const finalDb = JSON.parse(await Deno.readTextFile(fakeDbPath));
    const wjtIssues = finalDb.issues["web-jam-tools"] as FakeIssue[];
    assertEquals(
      sameLabelSet(wjtIssues.find((i) => i.number === 1)!.labels, ["Josh", "Helium"]),
      true,
    );
    assertEquals(wjtIssues.find((i) => i.number === 2)!.labels, []);
    assertEquals(wjtIssues.find((i) => i.number === 2)!.body, "Closed body preserved");
    assertEquals(wjtIssues.find((i) => i.number === 3)!.labels, []);
    assertEquals(wjtIssues.find((i) => i.number === 3)!.body, "PR body preserved");
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("create updates drifted target label, --json emits clean JSON, and retire blocks missing-target or unreconciled state", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  const service = new FakeGitHubService(allRepos(schema));
  // Pre-seed Helium with wrong hex/description in JaMmusic so create must align it via label edit.
  service.labelsByRepo["JaMmusic"].push({
    name: "Helium",
    color: "000000",
    description: "wrong description",
  });
  service.addIssue("JaMmusic", {
    number: 80,
    state: "open",
    labels: ["Hydrogen", "Josh"],
    body: "80",
  });
  service.addIssue("TimShermanMusic", { number: 81, state: "open", labels: ["Josh"], body: "81" });

  const statePath = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.remove(statePath);
  const deps = { runner: service.runner, sleep: NO_SLEEP };

  try {
    // JSON output across create, preview, transfer, retire must be valid JSON (no stray edit-issue logs).
    const cRes = await withConsole(() => main(["create", "--repo", "JaMmusic", "--json"], deps));
    assertEquals(cRes.code, 0);
    const cJson = JSON.parse(cRes.logs.join("\n"));
    assertEquals(cJson.repos[0].status, "updated");
    assertEquals(service.labelEditCalls.length, 1);

    const tRes = await withConsole(() =>
      main(["transfer", "--repo", "JaMmusic", "--state", statePath, "--json"], deps)
    );
    assertEquals(tRes.code, 0);
    const tJson = JSON.parse(tRes.logs.join("\n"));
    assertEquals(tJson.repos[0].verified, [80]);

    // Retire refuses when target Helium label is missing (TimShermanMusic never ran create).
    const rMissing = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "TimShermanMusic", "--state", statePath]),
      deps,
    );
    assertEquals(rMissing.ok, false);
    assertEquals(rMissing.repos[0].status, "blocked-missing-target");

    // Retire refuses when state ledger has an unreconciled failed-readback whose live open issue
    // neither carries Hydrogen nor matches expectedLabels (e.g. lost Hydrogen without receiving Helium).
    await runCreate(schema, parseMigrateArgs(["create", "--repo", "TimShermanMusic"]), deps);
    const stateObj = JSON.parse(await Deno.readTextFile(statePath));
    stateObj.issues["TimShermanMusic#81"] = {
      repo: "TimShermanMusic",
      number: 81,
      status: "failed-readback",
      beforeLabels: ["Hydrogen", "Josh"],
      expectedLabels: ["Josh", "Helium"],
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    await Deno.writeTextFile(statePath, JSON.stringify(stateObj, null, 2));

    const rUnreconciled = await runRetire(
      schema,
      parseMigrateArgs(["retire", "--repo", "TimShermanMusic", "--state", statePath]),
      deps,
    );
    assertEquals(rUnreconciled.ok, false);
    assertEquals(rUnreconciled.repos[0].status, "blocked-unreconciled");

    await Deno.remove(statePath);
    for (const args of [[], ["--state", statePath]]) {
      const result = await withConsole(() =>
        main(["retire", "--repo", "TimShermanMusic", ...args], deps)
      );
      assertEquals(result.code, 1);
      assertEquals(service.labelsByRepo.TimShermanMusic.some((l) => l.name === "Hydrogen"), true);
    }
    await Deno.writeTextFile(statePath, JSON.stringify(stateObj));
    const issue = service.getIssue("TimShermanMusic", 81)!;
    const scoped = ["--repo", "TimShermanMusic", "--state", statePath];
    const transfer = () => runTransfer(schema, parseMigrateArgs(["transfer", ...scoped]), deps);
    const retire = () => runRetire(schema, parseMigrateArgs(["retire", ...scoped]), deps);
    const edits = service.editCalls.length;
    for (const partial of [["Helium"], ["Helium"], ["Hydrogen"], ["Opus"], ["Josh"]]) {
      issue.labels = partial;
      const retry = await transfer();
      assertEquals(retry.ok, false);
      assertEquals(retry.repos[0].failed[0].status, "failed-readback");
      assertEquals((await retire()).ok, false);
      assertEquals(
        JSON.parse(await Deno.readTextFile(statePath)).issues["TimShermanMusic#81"].expectedLabels,
        ["Josh", "Helium"],
      );
    }
    issue.labels = ["Helium", "Josh"];
    assertEquals((await transfer()).repos[0].alreadyMigrated, [81]);
    assertEquals(service.editCalls.length, edits);
    assertEquals((await retire()).ok, true);

    // State file tracking a different migration pair fails closed.
    const wrongStatePath = await Deno.makeTempFile({ suffix: ".json" });
    try {
      await Deno.writeTextFile(
        wrongStatePath,
        JSON.stringify({ version: 1, from: "Argon", to: "Helium", issues: {}, retiredRepos: {} }),
      );
      const badStateRes = await withConsole(() =>
        main(["preview", "--repo", "JaMmusic", "--state", wrongStatePath], deps)
      );
      assertEquals(badStateRes.code, 1);
      assertStringIncludes(badStateRes.errors.join("\n"), "tracks Argon -> Helium");
    } finally {
      await Deno.remove(wrongStatePath).catch(() => {});
    }

    // Missing subcommand and unknown repo fail closed cleanly via main().
    const noSub = await withConsole(() => main([], deps));
    assertEquals(noSub.code, 1);
    const badRepo = await withConsole(() => main(["preview", "--repo", "NoSuchRepo"], deps));
    assertEquals(badRepo.code, 1);
    assertStringIncludes(badRepo.errors.join("\n"), 'unknown repository "NoSuchRepo"');
  } finally {
    await Deno.remove(statePath).catch(() => {});
  }
});

Deno.test("partially completed multi-repo run resumes cleanly without repeating finished repo or issues", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  let failRepo2Issue2 = true;
  const service = new FakeGitHubService(allRepos(schema), {
    onEditIssue: (repo, num) => {
      if (repo === "web-jam-back" && num === 2 && failRepo2Issue2) {
        failRepo2Issue2 = false;
        return { code: 1, stdout: "", stderr: "network interrupted mid-repo" };
      }
      return undefined;
    },
  });
  service.addIssue("JaMmusic", { number: 1, state: "open", labels: ["Hydrogen"], body: "JM 1" });
  service.addIssue("web-jam-back", {
    number: 1,
    state: "open",
    labels: ["Hydrogen"],
    body: "WJB 1",
  });
  service.addIssue("web-jam-back", {
    number: 2,
    state: "open",
    labels: ["Hydrogen"],
    body: "WJB 2",
  });

  const statePath = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.remove(statePath);
  const deps = { runner: service.runner, sleep: NO_SLEEP };

  try {
    await runCreate(
      schema,
      parseMigrateArgs(["create", "--repo", "JaMmusic", "--repo", "web-jam-back"]),
      deps,
    );
    const run1 = await runTransfer(
      schema,
      parseMigrateArgs([
        "transfer",
        "--repo",
        "JaMmusic",
        "--repo",
        "web-jam-back",
        "--state",
        statePath,
      ]),
      deps,
    );
    assertEquals(run1.ok, false);
    assertEquals(run1.repos[0].status, "ok"); // JaMmusic finished
    assertEquals(run1.repos[1].status, "failed"); // web-jam-back partially completed (#1 ok, #2 failed)
    assertEquals(run1.repos[1].verified, [1]);
    assertEquals(run1.repos[1].failed.map((f) => f.number), [2]);

    const editsAfterRun1 = service.editCalls.length;
    const run2 = await runTransfer(
      schema,
      parseMigrateArgs([
        "transfer",
        "--repo",
        "JaMmusic",
        "--repo",
        "web-jam-back",
        "--state",
        statePath,
      ]),
      deps,
    );
    assertEquals(run2.ok, true);
    assertEquals(run2.repos[0].verified, []); // JaMmusic had 0 repeated edits
    assertEquals(run2.repos[1].verified, [2]); // Only #2 was retried!
    assertEquals(service.editCalls.length - editsAfterRun1, 1);
  } finally {
    await Deno.remove(statePath).catch(() => {});
  }
});

Deno.test("human-readable reports and error paths: create failure, retire readback failure, held/failed formatting, bad schema/labels", async () => {
  const schema = await loadSchema(LABELS_YAML_PATH);
  const service = new FakeGitHubService(allRepos(schema), {
    onLabelDelete: (repo) => {
      if (repo === "AppersonAuto") {
        // Delete returns 0 without actually removing Hydrogen -> post-delete readback must fail!
        return { code: 0, stdout: "", stderr: "" };
      }
      return undefined;
    },
  });
  service.addIssue("JaMmusic", {
    number: 90,
    state: "open",
    labels: ["Hydrogen", "Sol"],
    body: "Mixed + owner",
    assignees: ["alice"],
  });
  service.addIssue("JaMmusic", {
    number: 91,
    state: "open",
    labels: ["Hydrogen", "Sol"],
    body: "Mixed only",
  });
  service.addIssue("JaMmusic", {
    number: 92,
    state: "open",
    isPullRequest: true,
    labels: ["Hydrogen"],
    body: "PR ignored in report",
  });

  const deps = { runner: service.runner, sleep: NO_SLEEP };

  // Human-readable preview shows active-owner, mixed-model, and ignored PR lines.
  const prev = await withConsole(() => main(["preview", "--repo", "JaMmusic"], deps));
  assertEquals(prev.code, 0);
  const prevText = prev.logs.join("\n");
  assertStringIncludes(prevText, "active-owner(assignees:alice)");
  assertStringIncludes(prevText, "mixed-model(Sol)");
  assertStringIncludes(prevText, "ignored PRs (never modified): #92");

  // Create succeeds on JaMmusic and AppersonAuto, then transfer prints held lines in text mode.
  const cr = await withConsole(() =>
    main(["create", "--repo", "JaMmusic", "--repo", "AppersonAuto"], deps)
  );
  assertEquals(cr.code, 0);
  assertStringIncludes(cr.logs.join("\n"), "JaMmusic: created");

  const tr = await withConsole(() => main(["transfer", "--repo", "JaMmusic"], deps));
  assertEquals(tr.code, 1);
  const trText = tr.logs.join("\n");
  assertStringIncludes(trText, "held #90: active owner");
  assertStringIncludes(trText, "held #91: conflicting model labels");

  // Retire on AppersonAuto fails post-delete readback loudly because Hydrogen was not actually removed.
  const ret = await withConsole(() =>
    main(["retire", "--repo", "AppersonAuto", "--state", "fixture.json"], {
      ...deps,
      writeTextFile: () => Promise.resolve(),
      readTextFile: () =>
        Promise.resolve(
          JSON.stringify({
            version: 1,
            from: "Hydrogen",
            to: "Helium",
            issues: {},
            retiredRepos: {},
          }),
        ),
    })
  );
  assertEquals(ret.code, 1);
  assertStringIncludes(ret.logs.join("\n"), "AppersonAuto: failed");

  // Validation errors: same --from/--to, unknown --to, unreadable --schema.
  const sameRes = await withConsole(() =>
    main(["preview", "--from", "Helium", "--to", "Helium"], deps)
  );
  assertEquals(sameRes.code, 1);
  assertStringIncludes(sameRes.errors.join("\n"), "must name different labels");

  const missingTo = await withConsole(() => main(["preview", "--to", "NoSuchLabel"], deps));
  assertEquals(missingTo.code, 1);
  assertStringIncludes(missingTo.errors.join("\n"), "not defined in");

  const badSchema = await withConsole(() =>
    main(["preview", "--schema", "/nonexistent/labels.yaml"], deps)
  );
  assertEquals(badSchema.code, 1);
  assertStringIncludes(badSchema.errors.join("\n"), "failed to load schema");
});
