import type { DiscoveryProducer } from "../../src/director/discovery_seam.ts";

/** Synthetic fresh snapshot with one selected Epic and its one open child. */
export const discoverFixture: DiscoveryProducer = (scope) => {
  if (scope.kind !== "epic") throw new Error("unexpected scope");
  const root = {
    ref: scope.ref,
    title: "Epic",
    body: "",
    state: "open" as const,
    epic: true,
    priority: null,
    labels: [],
  };
  const issue = {
    ref: { repo: "WebJamApps/web-jam-tools", number: 2355 },
    title: "Task",
    body: "",
    state: "open" as const,
    epic: false,
    priority: null,
    labels: ["Opus"],
  };
  return Promise.resolve({
    selected: [root, issue],
    issues: [root, issue],
    children: [{ parent: root.ref, child: issue.ref }],
    dependencies: [],
    dependencyClear: [issue],
    cycles: [],
    unverified: [],
    selectedComplete: false,
  });
};

export function discoverWithLabels(labels: string[]): DiscoveryProducer {
  return async (scope) => {
    const snapshot = await discoverFixture(scope);
    const change = (issue: typeof snapshot.issues[number]) =>
      issue.ref.number === 2355 ? { ...issue, labels } : issue;
    return {
      ...snapshot,
      selected: snapshot.selected.map(change),
      issues: snapshot.issues.map(change),
      dependencyClear: snapshot.dependencyClear.map(change),
    };
  };
}
