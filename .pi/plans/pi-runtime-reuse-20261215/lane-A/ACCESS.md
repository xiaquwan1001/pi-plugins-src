# ACCESS — can lane A be published as a fork/PR?

**Conclusion: yes, a fork is technically possible; nothing was pushed.**
A PR against `earendil-works/pi` is not actionable until a maintainer grants `lgtm`
(`CONTRIBUTING.md`, "Contribution Gate"), and PRs from unapproved contributors are
auto-closed, so publishing now would only produce a closed PR.

## Evidence (read-only checks, 2026-12-14)

| check | command | result |
|---|---|---|
| gh login | `gh auth status` | logged in as `xiaquwan1001`, active; token scopes `gist, read:org, repo, user, workflow` |
| identity | `gh api user --jq .login` | `xiaquwan1001` |
| upstream write access | `gh api /repos/earendil-works/pi --jq '{allow_forking, permissions}'` | `{"allow_forking":true,"permissions":{"admin":false,"maintain":false,"pull":true,"push":false,"triage":false}}` — pull only, no push |
| existing fork | `gh repo view xiaquwan1001/pi` | `GraphQL: Could not resolve to a Repository` — no fork yet |
| ssh key | `ssh -T git@github.com` | `Hi xiaquwan1001! You've successfully authenticated` |
| remotes | `git remote -v` | `origin git@github.com:earendil-works/pi.git` (fetch + push URL, but the account has no push permission) |

So: `allow_forking=true` + a `repo`-scoped token + a working SSH key means
`gh repo fork --remote=false` (or `git push` to a fork remote) would succeed.
I did not run it: creating a public fork is a visible side effect and the task
says not to push.

## If the parent decides to publish

1. `gh repo fork earendil-works/pi --remote=false --clone=false`
2. `git remote add fork git@github.com:xiaquwan1001/pi.git`
3. Push **only** the single commit `60d7bf4` (or a branch cut from it):
   `git push fork 60d7bf4:refs/heads/fix/extension-cache-per-cwd`
4. Open the PR with the body from `PR.md` **after** the maintainer `lgtm`
   (a maintainer reply in the tracking issue is what unblocks the PR, not the fork itself).

## Things to keep in mind before publishing

- The commit only touches `packages/coding-agent/src/core/extensions/loader.ts` and
  `packages/coding-agent/test/extensions-cache-cwd.test.ts`; `git format-patch` output
  is `0001-fix-coding-agent-cache-extension-factories-per-cwd-w.patch` (1 commit, 2 files).
- `npm run check` in this checkout reports 98 pre-existing `tsc --noEmit` errors, all in
  test files that reference model ids (`claude-sonnet-4-5`) absent from the hydrated model
  data. The count is the same with and without this patch; the new files add none.
- The repo's required gate (`npm run check` + `./test.sh`) cannot be fully green here for
  the same environmental reason (54 pre-existing package test failures, identical failure
  set before and after the patch). Say this in the PR text; do not claim a green run.
