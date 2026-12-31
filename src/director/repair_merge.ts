/** Read-only proof for retiring an unused notice. Never use a branch's current owner as PR identity. */
import { object, runGh } from "../backlog-groom/github.ts";
import type { CommandRunner } from "../shared/repos.ts";
import { compareBaseToTip, isCommitSha } from "./branch_target.ts";
import { invocationDigest } from "./invocation.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { VerifiedRepairTarget } from "./record.ts";

const query = `query($owner:String!, $name:String!, $number:Int!, $endCursor:String) {
 repository(owner:$owner,name:$name) { nameWithOwner pullRequest(number:$number) {
 number merged mergedAt headRefName headRefOid headRepository {nameWithOwner}
 baseRefName mergeCommit {oid}
 timelineItems(first:100,after:$endCursor,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]) {
 pageInfo {hasNextPage endCursor} nodes {
 ... on HeadRefForcePushedEvent {createdAt beforeCommit {oid} afterCommit {oid}}
 }
 }
 } }
}`;

export async function repairMerge(target: VerifiedRepairTarget, runner: CommandRunner = runGh) {
  const repo = target.repository, [owner, name] = repo.split("/");
  const response = await runner([
    "api",
    "graphql",
    "--paginate",
    "--slurp",
    "-f",
    "query=" + query,
    "-f",
    "owner=" + owner,
    "-f",
    "name=" + name,
    "-F",
    "number=" + target.number,
  ]);
  if (response.code) throw new Error("Merge history unavailable");
  const pages: unknown = JSON.parse(response.stdout);
  if (!Array.isArray(pages) || !pages.length) throw new Error("Missing merge history");
  const source = githubPullRequests(runner);
  async function ancestry(from: string, to: string) {
    if (from !== to) compareBaseToTip(await source.compare(repo, from, to), from, to);
  }
  let current = target.head, previous = 0, mergedHead = "", mergeCommit = "", mergedAt = 0;
  const updates: string[][] = [];
  for (const [index, page] of pages.entries()) {
    const repository = object(object(object(page).data).repository);
    const pr = object(repository.pullRequest), timeline = object(pr.timelineItems);
    const head = pr.headRefOid,
      merge = object(pr.mergeCommit).oid,
      time = Date.parse(String(pr.mergedAt));
    if (
      page.errors || repository.nameWithOwner !== repo || pr.number !== target.number ||
      pr.merged !== true || !(time >= Date.parse(target.verifiedAt)) ||
      pr.baseRefName !== target.baseBranch ||
      pr.headRefName !== target.branch || object(pr.headRepository).nameWithOwner !== repo ||
      !isCommitSha(head) || !isCommitSha(merge) || !Array.isArray(timeline.nodes) ||
      object(timeline.pageInfo).hasNextPage !== (index < pages.length - 1) ||
      (index && (mergedHead !== head || mergeCommit !== merge || mergedAt !== time))
    ) throw new Error("Unverified merge target");
    mergedHead = head;
    mergeCommit = merge;
    mergedAt = time;
    for (const node of timeline.nodes) {
      const at = Date.parse(String(node.createdAt));
      if (!(previous <= at && at <= mergedAt)) throw new Error("Unordered update history");
      previous = at;
      if (at < Math.floor(Date.parse(target.verifiedAt) / 1000) * 1000) continue;
      const before = object(node.beforeCommit).oid, after = object(node.afterCommit).oid;
      if (!isCommitSha(before) || !isCommitSha(after) || before === after) {
        throw new Error("Missing update");
      }
      await ancestry(current, before);
      updates.push([before, after]);
      current = after;
    }
  }
  await ancestry(current, mergedHead);
  const tip = await source.baseTip(repo, target.baseBranch);
  await ancestry(mergeCommit, tip);
  return {
    mergedHead,
    mergeCommit,
    tip,
    updatesDigest: await invocationDigest(JSON.stringify([target, updates, mergedAt])),
  };
}
