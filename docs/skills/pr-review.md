# PR review worked examples

These examples illustrate the procedure. The master designs named by the skill own the rules.

**Example — initial post (post #1), re-review with one remaining blocker and two now-fixed
findings.** Note that the only thing between the verdict line and `### 🛑 Must Fix Items` is the
heading itself, that `### Changes Since Last Review` sits after the Must Fix section, not before it,
that `### 🔵 Nits` sits last, directly beneath `### 🟡 Suggestions`, and that no row here mentions
CircleCI — this post is content-only:

```md
## PR Review Summary

**🛑 Changes Requested**

### 🛑 Must Fix Items

- 🛑 `handleHttpReq` swallows a rejected promise on network timeout, so a timed-out request never
  surfaces a failure and the cron job hangs silently (`src/uptime/cron.ts:42`).

### Changes Since Last Review

- ✅ Fixed: the missing unit test for `handleHttpReq` — added in `test/uptime.test.ts`.
- ✅ Fixed: the stale Non-goals bullet in the linked issue — raised as a Nit last review, since
  edited away.

### Checklist Verification

- **Mergeability**: ✅ No conflicts with `dev`.
- **Semver Bump**: 🟡 `package.json` was bumped twice without a change to `dev` (see Suggestions).
- **Snyk**: ✅ Clean.
- **Scope**: ✅ Matches linked issue.

### 🟡 Suggestions

- 🟡 Version bump — `package.json` was bumped twice even though `dev` did not move.

### 🔵 Nits

- 🔵 The PR body's "How to test locally" block names a worktree path that no longer exists — fix by
  rerunning `scripts/create-draft-pr.sh --update`; no commit needed.

🤖 Reviewed by Claude Code — Claude Opus 5.5
```

**Example — Step 4's single follow-up for the same PR, once CircleCI resolves failing.** It carries
the updated verdict, the CircleCI failure and the closing reviewer line, and nothing else: no
Checklist Verification block, no repeat of post #1's other Must Fix items, and — in this example,
since the only failing job is not the version-bump job — no Suggestions section either. **There is
no `### 🔵 Nits` section here, and there never is in a Step 4 follow-up**: post #1 already carried
the body-prose nit shown above, a CircleCI result is never body prose, and nothing from post #1 is
restated. The swallowed-rejection blocker from post #1 is still outstanding and still blocks the
merge, which is why the verdict stays red — but it is not restated here, because post #1 already
said it. The CircleCI job failing here ("Format check") is unrelated to the version bump, so per
Step 4 it adds its own Must Fix line rather than going under Suggestions:

```md
<!-- post #2 (Step 4, CircleCI failure follow-up) via deno task post-pr-comment -->

## PR Review Summary

**🛑 Changes Requested**

### 🛑 Must Fix Items

- 🛑 CircleCI "Format check" is failing — `deno fmt --check` found unformatted files in
  `src/uptime/cron.ts`.

🤖 Reviewed by Claude Code — Claude Opus 5.5
```

**Example — the same PR when CircleCI resolves passing.** There is no second post. Post #1 is the
whole review, and its verdict is final.
