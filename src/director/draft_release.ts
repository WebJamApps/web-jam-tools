/**
 * src/director/draft_release.ts — an author hands its finished draft to Director ("Handing over a
 * standalone draft" in `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * The release covers one pull request, branch and commit. Director checks it all again before it
 * assigns work.
 */
import {
  authorTool,
  checkPublisher,
  cleanCheckout,
  isOwnDraft,
  receiptDirectory,
  releaseLine,
  signedBy,
} from "./draft_author.ts";
import { DraftHold } from "./draft_publication.ts";
import { DirectorRefusal, verifyDraftCaller } from "./identity.ts";
import {
  githubPrAttributionSource,
  type PrAttributionSource,
  signature,
} from "./pr_attribution.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { DirectorOptions } from "./run.ts";

// Director may not write to a repository, so this fixed script saves the release beside the
// checkout's own Git records. A new release of the same commit replaces the old one.
const SAVE = String.raw`set -e; umask 077
temp=$(mktemp "$1/.handoff.XXXXXXXXXXXXXXXX")
printf '%s\n%s\n' "$3" "$4" > "$temp"
mv -fT -- "$temp" "$1/$2"`;

export async function releaseDraft(
  repository: string,
  number: number,
  options: DirectorOptions = {},
  pulls: Pick<ReturnType<typeof githubPullRequests>, "read"> = githubPullRequests(),
  source: PrAttributionSource = githubPrAttributionSource(),
): Promise<string> {
  const caller = await verifyDraftCaller(options);
  const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME");
  try {
    const pr = await pulls.read(repository, number);
    if (!home || !isOwnDraft(pr)) {
      throw new DraftHold("it is not an open draft in this repository");
    }
    const facts = await source.read({ repo: repository, number });
    if (facts.head !== pr.head) throw new DraftHold("its commit changed during the check");
    const signed = [
      signature(facts.body, "Work"),
      ...facts.comments.map(({ body }) => signature(body, "Fixed")),
    ].filter((author) => author !== undefined);
    let author: string | undefined;
    for (const name of signed) {
      if (authorTool(name) === caller.tool && await signedBy(name, caller.model, options)) {
        author = name;
      }
    }
    if (!author) {
      throw new DraftHold(
        signed.length
          ? `it is signed by ${[...new Set(signed)].join(" and ")}, not by the model running here`
          : "it has no signed author",
      );
    }
    const checkout = await cleanCheckout(pr, home);
    await checkPublisher(pr, author, caller.sessionId, checkout, options);
    const now = await pulls.read(repository, number);
    if (
      now.head !== pr.head || now.headBranch !== pr.headBranch || !isOwnDraft(now) ||
      await cleanCheckout(pr, home) !== checkout
    ) throw new DraftHold("its commit or checkout changed during the check");
    const line = releaseLine(pr, crypto.randomUUID().replaceAll("-", "").slice(0, 16));
    const saved = await new Deno.Command("/bin/bash", {
      args: [
        "-c",
        SAVE,
        "bash",
        await receiptDirectory(checkout),
        "director-draft-" + pr.head,
        caller.sessionId,
        line,
      ],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    if (!saved.success) throw new DraftHold("the release could not be saved");
    return line;
  } catch (error) {
    if (!(error instanceof DraftHold)) throw error;
    throw new DirectorRefusal("ineligible", `The draft was not released: ${error.message}`);
  }
}
