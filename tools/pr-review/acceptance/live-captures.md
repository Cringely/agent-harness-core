# Live API captures for the stage 1 hub (#146)

Recorded 2026-12-25 UTC against a disposable public repository on github.com, created for this purpose. Its `ci.yml` has one job, `build`, and runs when a pull request is opened, reopened or gets new commits, and on pushes to `main`. Each result is one observation of how GitHub behaved that day. GitHub does not promise any of it unless a section links to the docs.

The fixtures are in `test/fixtures/pr-review-live/`. Each one holds a chosen subset of the response fields, under wrapper keys that name the call, so a fixture is not a full response body. The repository is rewritten to `owner/example` with id `2001`, users to a placeholder login and id, and review node ids to placeholders. That keeps names out of the fixtures. It does not hide the disposable repository, because the commit and run ids are real. Some values were computed by the capture scripts: the file counts and error entry in `compare-305.json`, everything under `derived_timelines`, `trees`, `head_current_by_push` and `later_read` in `merge-base-fields.json`, the entries in `enroll-endpoint-status.json`, and the rewrite status in `api-created-check-run-failing-build.json`.

**Decisions**

| Capture | Decision |
|---|---|
| C1 | Task 10's rule is not enough as written. An API-created check run is listed as a job of the real run, so the job link accepts it. Ruled 2026-12-25 (`docs/decision-log.md`): a success also needs a runner and at least one step. Tasks 10 and 11 carry the rule |
| C3 | Use the head filter for the pulls listing, with the ref percent-encoded |
| C6 | Use `base.sha`, and refuse when it differs from the first parent. It holds the base tip from when the pull request was opened, and moves when the head is brought up to date with the base |
| C7 | No retention window for the activity endpoint was found in GitHub's docs, so Task 28 stops there and asks the coordinator, as its text says |

## C1: a check run created through the API

**Done:** a workflow on a side branch, triggered by `push` and holding `checks: write`, used the API to post a successful `build` check run on the head of an open pull request. This ran twice: once where the real `build` had passed, and once where it had failed. The second time the workflow also tried to change the real check run to a success.

**Came back** (`api-created-check-run.json`, `api-created-check-run-failing-build.json`):
- The forged check run has the same name, app (`github-actions`) and `check_suite.id` as the real one.
- The bound run's jobs listing then contained it as a second job, with the bound run's `run_id`, `run_attempt` and `head_sha`, and a `check_run_url` naming the forged check run. The listing had one job before the forgery and two after it.
- The forged job had no runner (`runner_id` and `runner_name` null), an empty `steps` array and empty `labels`. The real one had a runner, five steps and a label. The two also differ in `html_url`, `details_url` and `external_id`.
- The commit's check-runs listing returned both entries with `filter=all` and with the default filter. The default keeps only the newest attempt of a re-run job (C4), and it did not drop the forged duplicate.
- `run_after_forgery` in the first fixture was read several minutes after the forgery, once the base branch had moved, so its `pull_requests` base differs from the earlier snapshots.
- Changing the real check run was refused with 403. GitHub [announced that restriction](https://github.blog/changelog/2025-02-12-notice-of-upcoming-deprecations-and-breaking-changes-for-github-actions/#changes-to-check-run-status-modification) in February 2025.
- The failed run's own conclusion stayed `failure`, and its real job stayed listed as failed beside the forged success.
- Renaming a real check run did nothing. A side-branch workflow sent a new `name` for a passed and for a failed `build` check run. Both requests returned 200, and minutes later the check run and its job still read `build`. Sending a name together with a conclusion was refused with 403. A new output title was applied. No fixture holds this, because the names did not change.

**Settles:** the Task 10 fixtures, and it contradicted the plan. Task 10 and the design bound a check run when its id matched a job of a bound run, and expected a forged one to match none. It does match one. A real failure still blocks, because Task 11 fails the check on any bound failure. That left two openings, both reasoned from the rules and not captured:
- A bound run that lists no real job of the required name, such as one canceled before its jobs exist. The forged success is then the only bound result. A pull request that renames the job is already withheld by Task 12, because it edits `.github/`.
- A canceled real job whose cancel is excused by a forged success in a later attempt or a later bound run.

**Ruling (2026-12-25):** a success counts only when its job has a `runner_id` and at least one step. Every other result still counts without them. The limit has to apply to successes alone, because a real job that is skipped or canceled while queued may have no runner either, and ignoring it could let an older pass stand.

**What the ruling changes:** the job record in Task 10 gains the runner and steps fields, and the synthetic CI evidence has to fill them. The Task 10 test comment and the `requiredChecks` text in the design said a forged run matches no job, and both are corrected. Neither fixture has the forged success alone, so that test case is made by removing the real job from one of them. Task 11 needs a test with an older success beside a newer job canceled before it got a runner.

**Limits:**
- Do not use `external_id` or `details_url` to tell a real job apart. The request that creates a check run can set both.
- A forged failure would still withhold approval. That fails closed.
- The runner and steps difference is observed, not documented. So is the ignored rename, and the ruling relies on both: a real job that could be renamed would pass as another check with a genuine runner. Repeat this capture if GitHub changes the jobs listing or the check run update.
- Not captured: a forgery during or after a re-run, and which run it joins when several share a commit.

## C2: a second pull request from the same head branch

**Done:** opened a second pull request from the same head into another base, waited for its run, then closed it.

**Came back** (`second-pr-same-ref.json`):
- While both were open, both runs listed both pull requests in `pull_requests`, including the run that finished before the second pull request existed.
- After the second closed, both runs listed only the first. The second pull request's own run then looked like a run of the first, with the default branch as its base.
- The pulls listing by head ref still returned the closed one.

**Settles:** the Task 10 fixture. `pull_requests` reflects the present, not the event that started the run, so it cannot bind a run by itself. The `otherPullsOnHeadRef` count over `state=all` is what catches the closed case.

## C3: is a closed pull request with a deleted branch still listed

**Done:** opened a pull request from `c3/closed+x`, closed it, deleted the branch, then listed with `state=all&head=owner:<ref>`.

**Came back** (`closed-pr-listing.json`):
- With the ref percent-encoded, the closed pull request was listed, with `head.ref` and `head.repo.id` intact.
- With the ref unencoded, the listing was empty and returned no error. Leaving only the `+` unencoded gave the same empty result. Leaving only the `/` unencoded still worked.
- A head that never existed also returned an empty list, so the filter was applied.
- The encoded listing still held the pull request about ten minutes after the branch was deleted.

**Settles:** the listing strategy. Task 10 uses the head filter. An encoding mistake reads as "no other pull request", so the encoding test in Task 10 guards a check that would otherwise fail open.

## C4: re-running a completed run

**Done:** re-ran a successful run once and read it before and after.

**Came back** (`rerun-attempts.json`):
- The run id, `created_at` and `check_suite_id` stayed the same. `run_attempt` went from 1 to 2, and `run_started_at` moved.
- `jobs?filter=all` returned one job per attempt, each with its own id, `run_attempt` and `check_run_url`. `filter=latest` returned only attempt 2.
- Check runs behaved the same way: `filter=all` returned both, and the default filter returned the newer one.

**Settles:** the ordering rule for Tasks 10 and 11. `created_at` orders runs, not attempts. Attempts inside one run are ordered by the job's `run_attempt`.

## C5: a pull request with 305 changed files

**Done:** opened a pull request adding 305 files and read its diff through `compare/{base}...{head}` with `Accept: application/vnd.github.diff`.

**Came back** (`compare-305.json`):
- The compare diff had 305 `diff --git` headers, matching `changed_files` and the paged file listing with none missing.
- The same comparison as JSON listed only 300 files, with no error.
- The pull request's own diff endpoint answered 406 and named a 300-file maximum.

**Settles:** the Task 8 fixture. The compare diff was complete at 305 files. The capture did not look for the size at which it stops being complete, so Task 8's comparison with the file listing is still needed.

## C6: the base recorded on a merged pull request

**Done:** five merges into a base branch that had moved. One was a squash and the rest were merge commits.

**Came back** (`merge-base-fields.json`):

| Case | Base fields after merge | Equal to the first parent | Merge tree equals head tree |
|---|---|---|---|
| Merge commit, base moved after opening | Base tip at opening | No | No |
| Squash, base moved after opening | Base tip at opening | No | No |
| Ordinary push to the head after the base moved | Base tip at opening | No | No |
| Head updated from the base after it moved | Base tip at merge | Yes | Yes |
| Branch cut before the base moved, opened after | Base tip at opening, also the tip at merge | Yes | No |

- The base fields are REST `base.sha` and GraphQL `baseRefOid`. They agreed in every reading.
- Neither changed when the base advanced, when an ordinary commit was pushed to the head, or at the merge. Both moved when the head was brought up to date, whether through GitHub's update-branch endpoint, a pushed merge or a pushed rebase. The two pushed cases were read while open and were not merged.
- The first two merges read the same several minutes later, after more base advances and a force push of the base. No reading was taken hours or days after a merge.
- One open pull request held a newer `base.sha` when read again after the base branch was force-pushed. No reading was taken just before that push, so the cause is not shown.
- The commit's pulls listing has `merged_at` but no `merged` field. The single pull response has both.

**Settles:** the base field for Task 28. Use `base.sha`, keep the design's check that `baseRefOid` agrees, and refuse when it differs from the first parent. This is not the case where the plan calls for refusing every time. A pull request that was current with its base at merge matches. The last row shows that a match alone does not prove the head was current, so the recipe's separate tree check stays necessary.

## C7: review edits and a force push

**Done:** the repository owner posted two comment reviews and edited the body of one. Then force-pushed the disposable repository's default branch back by one commit.

**Came back** (`review-edit.json`, `force-push-activity.json`):
- Unedited, `lastEditedAt` was null and `userContentEdits.totalCount` was 0. After one edit, `lastEditedAt` was set and the count was 2, because the original body is counted as an entry too.
- The activity listing filtered to `force_push` went from empty to one entry. It carries `before`, `after`, `ref`, `activity_type` and the time in `timestamp`.

**Retention:** none was found. The main pages read were the [REST reference for repository activities](https://docs.github.com/en/rest/repos/repos?apiVersion=2022-11-28#list-repository-activities), the [activity view page](https://docs.github.com/en/repositories/viewing-activity-and-data-for-your-repository/using-the-activity-view-to-see-changes-to-a-repository) and the [changelog entry that introduced the view](https://github.blog/changelog/2023-05-31-view-repository-pushes-on-the-new-activity-view/). The `time_period` parameter accepts up to `year`, but that is a query filter and says nothing about how long entries are kept. The 30-day limit in the docs belongs to the separate events API. GitHub also says the web activity view [is less complete than audit log exports](https://docs.github.com/en/code-security/reference/security-incident-response/investigation-tools).

**Not captured:** an App approval edited by another account, which is the case Task 28 guards against.

**Settles:** the Task 28 fixtures and the timestamp field. No documented value was found for `ACTIVITY_RETENTION_DAYS`, so an empty listing cannot be shown to mean that no force push happened. Task 28 stops and asks the coordinator.

## C8: enrollment endpoints without the two extra permissions

**Done:** minted the App's current token (`pull_requests: write`, `contents: read`, `checks: read`) and called both endpoints on the public repository.

**Came back** (`enroll-endpoint-status.json`):

| Endpoint | Status | `x-accepted-github-permissions` |
|---|---|---|
| `GET .../actions/permissions/workflow` | 403 | `administration=read` |
| `GET .../actions/secrets` | 403 | `secrets=read` |
| `GET .../pulls` (control) | 200 | `pull_requests=read` |
| `GET .../actions/runs` (control) | 200 | `actions=read` |

- The operator's own login got 200 from both enrollment endpoints, so the 403s come from the token. Those bodies are in the fixture.
- The runs listing answered 200 although the token does not hold `actions`. The repository is public, so this does not show that a private one would.

**Settles:** which permissions the two endpoints ask an App for, `administration: read` and `secrets: read`. The choice to give them to the App, and not run enrollment under the operator's login, is the operator's ruling recorded in Task 25. Whether adding them is enough was not tested, because the App does not hold them.
