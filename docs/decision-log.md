# Decision log

One entry per consequential choice, written when the choice is made. Roles only, never people.

## 2026-11-11: hub topology for the portable PR reviewer (#146)

- Choice: the App reviewer runs as one hub that only the operator controls (the workstation runner now, a homelab container later), reviewing every enrolled repository from outside through the GitHub API, with no reviewer secret stored in any reviewed repository.
- Rejected: a reusable workflow in this repository called from each reviewed repository on GitHub Free, because private Free repositories have no environments, so the secrets would be repository secrets that any writer's branch workflow can read. A composite action or a copied workflow per repository, for the same reason and because each puts security-bearing YAML in every repository. GitHub Pro plus a reusable workflow, kept as the named reversal option, because the operator chose to stay on Free.
- Flips if: the operator wants GitHub itself to refuse merges without the App's approval, an enrolled repository gains a writer outside the household, or the single hub host becomes the availability problem.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-11-11: the workstation service-account token stays as is (#146)

- Choice: the user-scope 1Password service-account token on the stage 1 workstation, which reads the whole reviewer vault (the App key, the model credential and about nine unrelated credentials) and is inherited by every process, is accepted as is. The spec records it as an accepted residual: on stage 1 the isolation between the model phase and the App key is a property of the hub's code, not of the operating system. Stage 2 must hold the token only in the key-holding process, and the model phase and the `claude` child never inherit it.
- Rejected: moving unrelated credentials to their own vault and service account, and dropping the user-scope variable, both proposed by the security review of the hub design.
- Flips if: a reviewed repository gains a writer outside the household, or an agent session on the workstation is found to have read a reviewer credential it was not handed.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Accepted residual.
- Drafted by: coordinator, from a security-review finding. Decided by: operator.

## 2026-11-11: the merge guard has no override (#146)

- Choice: the harness merge guard has no override of any kind. A pull request the App cannot vouch for is merged by the operator in the GitHub web UI, and agents never merge it. The coordinator's admin-bypass merge path ends in each enrolled repository, this one included, when the guard's enforcement is switched on there.
- Rejected: an operator-authorized override through an operator-only token or a per-PR authorization, raised by the builder check of the hub design.
- Flips if: the volume of cannot-vouch pull requests makes web-UI merging by the operator the bottleneck.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Approval enforcement.
- Drafted by: coordinator, from a builder-check finding. Decided by: operator.

## 2026-11-11: squash or merge-commit merges only in enrolled repositories (#146)

- Choice: enrolled repositories merge pull requests by squash or by merge commit, never by rebase, and the merge guard denies `--rebase`. The deployer's chain of custody then reads exactly one first-parent commit per pull request and can check each against the approved head.
- Rejected: allowing rebase merges and teaching the deployer to group a pull request's rebased commits and check only the last against the head, because it adds grouping logic to the one check outside a writer's reach.
- Flips if: an enrolled repository needs rebase merges.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Approval enforcement and Coordinator calls.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-11-11: the App bot's user id comes from the harness pin, never the reviewed repository (#146)

- Choice: the merge guard and the deployer take the App bot's user id from the harness checkout at the pinned SHA or from the hub's own config, never from any file in the reviewed repository. The repository manifest may carry an enrolled flag, and the guard denies when that flag and the pin-side enrolled list disagree.
- Rejected: reading the bot user id and the read account from the committed repository manifest, protected by the cannot-vouch floor. A repository file is writer-controlled, and on Free a writer can push straight to the default branch, so a manifest-sourced id would let a writer point the gate at an account they control.
- Flips if: nothing on Free. A writer's own harness sessions have no pin-side source and deny every merge in an enrolled repository, so writers merge in the web UI.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Approval enforcement.
- Drafted by: coordinator, reversing a call made in revision 1 after a security-review finding. Decided by: coordinator.

## 2026-11-11: the merge guard's enrolled list is operator-only config, and its enforcement state decides (#146)

- Choice: the merge guard reads the list of enrolled repositories and the account it reads as only from operator-only local config (the hub's own config, or an account-level file written from it), never from the public harness repository and never from a reviewed repository. The bot user id may still come from the harness pin, because it is public. The guard enforces where the list has the repository with enforcement on. Enrollment adds the manifest's enrolled field, as `true`, only when it switches enforcement on, and the field can only add denials. The guard denies when the list enforces and the field is missing or not `true`, and when the field is present and the list does not enforce. When the operator-only source is absent and the manifest carries the field with any value, `false` included, the guard denies every recognized merge form. When the source is absent and the manifest has no field, the guard does not enforce. When the source exists but cannot be read, does not parse or fails its schema, the guard denies every recognized merge form whatever the manifest says. This amends the entry above, which allowed the enrolled list to sit at the harness pin.
- Rejected: keeping the enrolled list at the harness pin, because the pinned checkout is the public repository and the list names private repositories. Denying only in sessions marked as the operator's at the account layer, because a writer could then switch the guard off by setting the manifest flag to false in any other session. Denying in every repository that has a harness manifest whenever the source is unavailable (the coordinator's own earlier direction), reversed because it bought nothing against a writer and locked public harness users and config-less operator sessions out of merging in every harness project. The guard is a tripwire for agents, not a barrier against human writers. A writer who can delete the field by direct push can equally delete the guard's hook files, which the spec already lists as not stopped. Enforcing wherever the list names the repository or the manifest carries the field, because it contradicted the comment-only rollout and invited reading a `false` field as off. Treating an unreadable or malformed source as absent, because it let every merge through in an enrolled repository whose field a writer had stripped.
- Flips if: a writer is shown to use agent sessions to strip the enrolled field.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Approval enforcement.
- Drafted by: coordinator, from a security re-review finding. Decided by: coordinator.

## 2026-11-12: per-repository required checks for the PR reviewer, ahead of stage 1 (#318)

- Choice: the PR reviewer reads each repository's required checks and CI workflow path from its own policy. This repository's policy is built in, and any other repository's comes from an operator-only policy file outside every checkout. A repository without a valid entry gets no review and nothing posted. So another repository can reach `APPROVE` before the portable reviewer's stage 1 lands.
- Rejected: building the stage 1 plan first and fixing this inside it. Keeping every repository other than this one comment-only until stage 1.
- Accepted: other repositories can reach `APPROVE` while one process still holds the App key and hands writer-supplied text to the model (#146, I2).
- Flips if: a reviewed repository gains a writer the operator does not control, or stage 1's process split lands, which removes the accepted residual.
- Drafted by: coordinator. Decided by: operator.

## 2026-11-12: publish deny rules and skill ship through the project installer (#274)

- Choice: `install/Install-Harness.ps1` merges the deny of raw `gh pr create`, `gh issue create`, `gh pr merge`, `gh alias set` and related forms (14 rules) from `core/claude/templates/settings.permissions.json` into each project's `.claude/settings.json`, and installs the `publish` skill from `core/claude/skills/` into `.claude/skills/`. Both apply to every installed project, whatever its layers. The skill finds the tool through the `coreRepo` value in the project's gitignored sidecar, so no machine path is committed.
- Rejected: user-level deny rules and the skill shipped through the account layer, as the plan first proposed. Gating the rules on the code layer, since a documents project files issues too.
- Accepted: a project whose repository owner has no entry in the publish tool's local configuration can neither run raw gh publishing nor use the tool until one is added.
- Flips if: an installed project has to publish through raw gh, which would call for a per-project opt-out.
- Drafted by: coordinator (deny scope), the agent that built it (skill route and layer scope). Decided by: operator for the deny scope, 2026-11-11. The skill route and the layer scope are coordinator defaults the operator may overturn.

## 2026-11-12: the portable PR reviewer spec is approved, stage 2 on hold (#146)

- Choice: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, revision 2, becomes the plan of record. Stage 1 gets an implementation plan next, starting with the split that keeps the App key out of the process that reads writer text.
- Held: stage 2 (the homelab container), with its credential type and host, until the operator lifts the hold.
- Rejected: keeping the October in-repository Actions design.
- Drafted by: coordinator. Decided by: operator.

## 2026-11-13: a required check binds only to this pull request's own CI run (#146)

- Choice: a check run counts only as a job of a `pull_request` workflow run that comes from this repository and matches the pull request's head SHA and head ref. It must also be listed against the default branch and come from the only pull request ever opened from that branch. A pull request whose base was ever changed binds no run. Push-event runs no longer bind. Every bound run for a required check must succeed, and a cancelled run is excused only by a later success.
- Rejected: binding on path, head SHA, event and head branch alone, because a second pull request into a writer-controlled base can pass for the real one. Binding on the run's `pull_requests` list alone was rejected because GitHub documents it as matching open pull requests, not the one that triggered the run. Comparing a run's creation time against the last base change was rejected because a run's base is fixed by the triggering event, which precedes the run record, so a run created just after a retarget can still have tested the old base.
- Cost: a branch whose first pull request was closed cannot get `APPROVE` on a new pull request, and a pull request that was retargeted cannot get `APPROVE` at all. In both cases the writer opens a new pull request from a new branch.
- Drafted by: coordinator. Decided by: coordinator, after the operator approved revision 2 of the spec. Flagged to the operator, and awaits the operator's approval as part of revision 3.

## 2026-11-13: enrollment reads a reviewed repository only in readers that hold no credential (#146)

- Choice: every enrollment step that reads writer-controlled content (the CI workflow, the target's existing `.claude/` content, its Actions secret names, and the review the App posts back) runs as a code-only reader with no model, a read-only installation token for that one repository and no write, merge, approve or 1Password credential. The reader returns a structured result: pass or fail with a reason code, counts, ids, hashes, and names and paths that pass a character allowlist and length cap. The coordinator session, which holds the operator's `gh` login, is the actor: it writes only from that result and never reads the content itself.
- Rejected: the coordinator reading the content through the contents API as data, because reading as data stops the content from running as code but does not stop it steering a model session that holds a credential. Running every enrollment step in a disposable environment with a one-repository token, because most steps need no write access at all, and that environment stays available for step 6 only.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Enrolling a repository.
- Drafted by: coordinator. Decided by: coordinator, after the operator approved revision 2 of the spec. Flagged to the operator, and awaits the operator's approval as part of revision 3.

## 2026-11-12: git installs on Linux through apt without a version pin (#310)

- Choice: on Linux the installer installs git with `sudo apt-get install -y git`, unpinned. This is a named exception to the exact-version rule for installs, limited to an apt spec that carries an `unpinned` reason in place of `version`. Ubuntu's archive keeps only the current patched build, so an exact pin fails once that build is superseded.
- Rejected: pinning the unpatched build old enough for the 30-day rule. Dropping the Linux install and leaving install-by-hand guidance.
- Accepted: a Linux git install resolves at run time to whatever the archive currently carries.
- Drafted by: coordinator. Decided by: operator.

## 2026-11-13: installed project rules stay gitignored (#310)

- Choice: revert #330, so `.claude/rules/` in this repo goes back to being untracked installer output. A corrected live check showed isolated worktree agents already load the project rules without tracking them.
- Rejected: keeping the tracked copies and teaching the installer to accept a tracked rule that matches core's source, which would add code for a case nothing needs.
- Accepted: top-level `claude --worktree` sessions in this repo do not get the installed rules.
- Drafted by: coordinator. Decided by: operator.

## 2026-11-14: per-project opt-in to raw gh pr merge (#274)

- Choice: a project whose committed `.claude/.harness-manifest.json` records `allowRawPrMerge` with a non-empty risk sentence gets the publish deny fragment without its two canonical `gh pr merge` rules, and any copy of them already in its deny list is removed. The default install still denies them everywhere. The flag-first `gh pr * merge *` rules and every create and alias rule stay in both cases.
- Rejected: a new `-AllowRawPrMerge` installer switch, which would need its own sticky-or-not rule across re-installs and could relax the deny from a command line nobody reviews. The manifest key follows the `allowUnpinnedPlugins` precedent, is committed with the project, and names its risk.
- Rejected: removing `gh pr merge` from the shared fragment, which would relax it for every project.
- Accepted: Claude Code deny rules match by prefix, so the opt-in allows every `gh pr merge` form that starts with the subcommand, not only `--admin --match-head-commit`.
- Drafted by: general-purpose lane agent. Decided by: operator (option C, 2026-11-14). The manifest-key shape is a coordinator default the operator may overturn.

## 2026-12-22: sandboxed agents run in a dedicated VM (#236)

- Choice: unattended coding runs move to a dedicated VM on a separate, non-production hypervisor, behind a gateway VM that holds the model credential and controls all network access.
- Rejected: Docker Sandboxes on the workstation, which the coordinator recommended because its network rules and credential proxy already exist. GitHub Actions or Claude cloud, because no built-in egress limit was found for Actions and Claude cloud skips user-level hooks and agents. WSL2, because Microsoft says it is not a sandbox for untrusted code.
- Accepted: this project builds and maintains the gateway, image and reset.
- Spec: `docs/superpowers/specs/2026-12-22-agent-sandbox-design.md`, awaiting approval.
- Drafted by: coordinator. Decided by: operator (runner choice only).

## 2026-12-22: the reviewer split lands before the first sandbox pull request (#146, #236)

- Choice: #146 stage 1, Part A, which moves the App key out of the process that reads pull request text, lands before any sandboxed agent's pull request is opened.
- Rejected: accepting the shared process for the sandbox's first version, which the coordinator recommended because the reviewer's model has no tools.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-22: the sandbox build runs on a full skill stack (#368)

- Choice: a full stack leads the build. PStack, from a pinned and edited local copy, is the coordinator's pick and awaits approval.
- Rejected: borrowing three PStack texts and installing nothing, which the coordinator recommended because the stacks mostly repeat existing skills.
- Flips if: the pilot bypasses a safeguard, or the reviewer split shows no benefit.
- Spec: `docs/superpowers/specs/2026-12-22-pstack-pilot-design.md`, awaiting approval.
- Drafted by: coordinator. Decided by: operator (full stack), coordinator (PStack).

## 2026-12-23: both 2026-12-22 specs approved (#236, #368)

- Choice: the agent sandbox design and the PStack pilot design are approved. Work starts with preparing PStack, then #146 stage 1 Part A, then the sandbox. The sandbox's credential test may run alongside Part A.
- Still needs its own confirmation: any bridge, firewall or VM change on the hypervisor, the model credential's terms of use, and whether to keep PStack after Part A.
- Rejected: changing either spec first.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-24: the PStack copy is an allowlist, and Superpowers is off as a whole (#368)

- Choice: 25 files ship instead of the whole folder, `arena` is left out, and Superpowers and the GitHub plugin are disabled for this repository during the pilot. Pull requests keep the `publish` skill's layout, where revision 1 had taken PStack's headings.
- Rejected: editing the whole folder, because a file on disk can be followed even when its skill is off. Switching off single Superpowers skills, which Claude Code does not support for marketplace plugins.
- Drafted by: coordinator, from an independent review. Decided by: coordinator, within the approved spec. The operator may overturn it.

## 2026-12-24: PStack's text may guide agents that hold credentials, for the pilot only (#368)

- Choice: agents following the pinned PStack copy may hold the operator's GitHub login during the pilot, as an exception to the rule that a step reading third-party files holds no write credential. Revision 2 of the pilot design is confirmed.
- Accepted risk: PStack's text misleads an agent that can push, merge or publish. The copy is pinned, was read in full by agents without a shell, edited, and independently reviewed.
- Rejected: holding the pilot until the operator reads all 25 files.
- Ends with: the pilot. Keeping PStack afterward needs a new ruling.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-24: the reviewer, publish tool and sandbox move to their own repository (#146, #236)

- Choice: after #146 stage 1 Part A lands here, the reviewer, the publish tool and the sandbox live in a separate repository. The merge guard hook, the publish skill and the deny rules stay in the harness. The sandbox is built in the new repository from the start, which replaces the `tools/sandbox/` location in its spec.
- Rejected: keeping everything here, because this repository is a process layer and routine harness work would share a repository with the code that checks it. Moving before Part A, because Part A removes much of the reviewer's tie to the repository it lives in.
- Flips if: these tools are only ever used on this repository.
- Drafted by: coordinator. Decided by: operator.
- Later (2026-12-29): the order changed. See "2026-12-29: the sandbox comes first".

## 2026-12-25: a passing check counts only when its job ran (#146)

- Choice: the reviewer counts a success only when its job has a runner and at least one step. Every other result still counts. The stage 1 plan (Tasks 10 and 11) and the hub design carry the rule.
- Why: a live capture showed that GitHub lists a check run created through the API as a job of the real CI run, so the planned job link would accept a forged pass.
- Rejected: keeping the job link alone. Applying the limit to every result, because a job cancelled before it got a runner would then be ignored and an older pass could stand.
- Accepted: GitHub documents neither the difference nor that it ignores a new name sent for a real check run. The rule relies on both, and both were measured.
- Flips if: GitHub changes how it lists these jobs, or lets a workflow rename a real check run.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-25: nobody pushes to master directly (#235)

- Choice: the administrator bypass on the default ruleset applies only to pull requests. It was allowed on direct pushes too. Other writers already needed a pull request.
- Accepted: an agent holding the operator's login can still bypass the review rule on a pull request, or edit the ruleset.
- Rejected: removing the bypass, because the operator is the only code owner and cannot approve their own pull requests, so changes to owned paths could not merge.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-27: the merge guard's fields live in the hub config (#146)

- Choice: `mergeGuard` on each repository's entry and the top-level `guardReadAccount` are keys of the one hub config, beside the review policy.
- Why: the spec needs both fields and its schema left them out. The guard's repository list and read account may come only from operator-only local config.
- Rejected: keeping them in this repository or in a reviewed one, which the spec rules out.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Approval enforcement.
- Drafted by: coordinator. Decided by: operator, with the plan.

## 2026-12-27: secrets reach the hub over framed stdin (#146)

- Choice: the hub receives the App key and its other secrets as named frames on stdin, written by the operator's runner around each `op read`. The hub config holds only `op://` references.
- Rejected: command-line arguments, a long-lived process's environment, files and logs, which the spec's rule I3 rules out for secrets, with two named exceptions.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, I3.
- Drafted by: coordinator. Decided by: operator, with the plan.

## 2026-12-27: how the current reviewer reads the hub config (#146)

- Choice: three rules. `workflowPath` on a required check stays the one optional key. One invalid entry refuses the whole file, for every repository in it. An entry's `comment-only` mode takes effect in the current command line, without waiting for the hub.
- Why: a check whose job lives in the main CI workflow has no second path to name. The approved spec refuses a partly valid file. A mode the tool accepted and ignored would let it post an approval on a repository its operator set to comment-only.
- Rejected: keeping the per-entry isolation #349 added, because the approved spec refuses a partly valid file.
- Accepted: a typo in one entry stops every other repository's reviews until it is fixed.
- Flips if: one repository's typo stopping every other repository's reviews costs real review time.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Configuration schema.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-27: this repository's reviewer policy is no longer built in (#146)

- Choice: this repository's required checks, CI workflow path and Pester coverage rule come from its entry in the operator's hub config, like any other repository's. This replaces the built-in policy in the 2026-11-12 entry on per-repository required checks (#318).
- Rejected: keeping a built-in copy that the file has to match, because the plan makes the hub config the only source.
- Accepted: the code no longer refuses a hub config that asks less of this repository than `.github/workflows/test.yml` runs. A test ties only the example file to that workflow, so a new required job needs an edit to the operator's own file. The "CI required" ruleset still applies at merge.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Configuration schema.
- Drafted by: coordinator. Decided by: operator, with the plan.

## 2026-12-27: review-merge checks protected paths itself on every merge (#373)

- Choice: `review-merge` reads CODEOWNERS and the files GitHub's test merge changes on every run, and refuses a change to a protected path unless `--allow-admin` was passed. With the flag, such a change merges only when every administrator bypass check passes, whatever merge state GitHub reports. It also refuses when it cannot tell whether a path is protected. It decides again from fresh reads just before the merge.
- Choice: `review-merge` makes only merge commits. The rebase method is removed, because a rebase can write changes the test merge does not show.
- Rejected: relying on GitHub's merge state, because it reported `CLEAN` on such pull requests.
- Rejected: merging under `--allow-admin` without the bypass checks when GitHub reports `CLEAN`, because the cause of those reports is not known, so `CLEAN` does not show that the rules on the base branch are met.
- Rejected: keeping rebase behind an ancestor check, because nothing uses it.
- Drafted by: coordinator. Decided by: operator for the check on every merge, coordinator for the bypass checks on `CLEAN` and for removing rebase.

## 2026-12-27: GitHub's own change of a base branch counts as a retarget (#146)

- Choice: no CI run binds when the pull request has a `base_ref_changed` event or an `automatic_base_change_succeeded` one.
- Why: the 2026-11-13 entry says a pull request whose base was ever changed binds no run, and the spec names only the first event. When a base branch is merged and deleted, GitHub moves the pull requests based on it to the merged one's base and documents a separate event for that. A run made against the old base would otherwise bind.
- Unproven: which event such a move records was read in GitHub's documentation, not captured.
- Cost: a stacked pull request that GitHub moved to the default branch cannot get `APPROVE`. The writer opens a new one from a new branch.
- Rejected: the first event alone.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-27: a CI run with no result for a required check counts as canceled (#146)

- Choice: when a run of a required check's own workflow holds no counted result for that check, the reviewer treats it as a canceled result. Only a success in a run created later excuses it. Otherwise the check is incomplete.
- Why: a newer run canceled before its jobs existed, or one still queued, never got to test. Without this rule an older pass on the same commit would still count.
- Rejected: letting such a run add nothing, which is what the design said until now. Its text is corrected.
- Cost: a pull request whose newest run was canceled that early cannot get `APPROVE` until a later run passes.
- Later (2026-12-28): a later success no longer excuses a run that is still queued. See "a CI run that has not completed withholds approval" below.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, `requiredChecks`.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: which files the reviewer sends as harness standards (#146)

- Choice: the harness standards are the spec's list: the guardrails template, the core `fix-quality.md`, and the account `bounded-review.md` and `security.md`, read from the reviewer's own checkout.
- Why: the plan named `account/claude/rules/fix-quality.md`, which does not exist. A missing harness standard stops every review, so the plan as written would have stopped all of them.
- Rejected: skipping a missing file, because a review without its standards would still be able to approve.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Configuration schema.
- Drafted by: coordinator. Decided by: coordinator, following the approved spec.

## 2026-12-28: a CI run that has not completed withholds approval (#146)

- Choice: a required check passes only when every CI run of its workflow that counts for the pull request has completed. The reviewer reads this from the run's status.
- Why: a re-run keeps its run's id. Until the new attempt's jobs are listed, the only result there is the older attempt's pass, which would have counted.
- Rejected: comparing attempt numbers. A re-run of only the failed jobs may leave a passed check with no result in the new attempt, and no capture shows how GitHub lists that, so the rule could withhold approval from a good re-run for good.
- Accepted: when a new attempt is canceled before its jobs exist, the run is completed and the older attempt's pass still counts. That pass is a real one, for the same commit and the same workflow.
- Cost: approval waits for the whole workflow run, including jobs that no required check names.
- Flips if: a capture shows how GitHub lists a passed check after a re-run of only the failed jobs. The attempt number could then close the accepted case.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, `requiredChecks`.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: pull request text that looks like the provenance line is marked, not refused (#146)

- Choice: when a file name or the Docs verdict line holds a line that could be read as the review's provenance line, the reviewer posts the review and puts `quoted: ` in front of that line. Text the model wrote in that form still refuses the review, as the spec says.
- Why: the author of a pull request writes its description and file names. Refusing on them would let an author stop a review with nothing posted to show it.
- Rejected: posting such text unchanged. The deployer's reader would then find a second line in that form and refuse a review that was honest.
- Accepted: an author can still try to get the model to quote such a line, which refuses the review. Nothing is posted, so the pull request gets no approval.
- Later (2026-12-28): a finding's path and the observed instructions are marked too, because the prompt asks the model to repeat the pull request's text there. The refusal is left for its summary and for a finding's title and detail. Decided by: coordinator, as a logged reversible default the operator may overturn.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Approval enforcement.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: where the review command gets its public-repository term list (#146)

- Choice: `review` takes an optional `--terms`, the personal-term file `premerge` already reads, and `review-merge` passes the one its config names. A public repository with no list is refused before the model runs. No flag or environment variable turns the check off.
- Why: the spec's `publicScanRef` is read by the hub, which is not built yet. Without a source today, the check would refuse every review of this repository, which is public.
- Rejected: reading the git config `harness.personalTermsFile`, because the command runs outside every checkout and would find no value. Making `--terms` required, because a private repository is not checked against it.
- Commit ids: the file must also carry `staleIds`, an empty list when there are none, which `review` checks and `premerge` ignores. Reading a missing key as an empty list was rejected, because a misspelled key would turn the check off with nothing said. An id is matched on its first 7 characters, so the plan's whole-entry match is not used: it misses the short form reviews usually write.
- Cost: any other script that runs `review` on a public repository must add `--terms`, and the operator must add `staleIds` to the file before the next review that passes it.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Coordinator calls.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: a path shaped like a Windows short name withholds approval (#146)

- Choice: a pull request that changes any path with a segment shaped like a Windows 8.3 short name, such as `CLAUDE~1`, cannot get `APPROVE`.
- Why: on a volume with short names on, git can check `CLAUDE~1/x` out into `.claude/`, so the change reaches a protected directory under another name.
- Rejected: matching only names that look like a protected path. Once four names share a beginning, Windows may use a hashed short name, which does not show the directory it stands for.
- Cost: a file really named like that is merged by hand.
- Flips if: such file names turn out to be common in an enrolled repository.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, the fixed floor.
- Drafted by: coordinator, from a review finding. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: a failed GitHub read in phase A is an error, not a refusal (#146)

- Choice: when phase A hits anything it did not expect, a GitHub read that fails included, it prints no status line and exits 1. A refusal, with its code and exit 2, is only for a rule the tool applied on purpose. Nothing is written or posted in either case.
- Why: the hub reads any exit but 0 and 2 as a failed phase. An outage reported as a refusal would look like a decision about the pull request.
- Rejected: following the word in the spec's table, which lists a snapshot API error as a refusal. What the table requires, that no review happens, holds either way, and `review` already exits 1 for the same failure.
- Exception: a 403 on a linked issue stays a refusal with its own code, `issue-forbidden`.
- Exception: a 406 on the compare diff is taken as GitHub saying it will not render that diff, not as a failed read. It still ends in a file, or a `COMMENT` from `review`, that says no model review ran. `review` used to treat every failed read of the diff that way, and now exits 1 on the others.
- Unproven: that the compare endpoint answers 406 at all. The captured 406 came from the pull request's own diff endpoint, and the compare diff was complete in that same capture (`tools/pr-review/acceptance/live-captures.md`, C5). A compare read of a diff GitHub refuses to render would settle it. Any other status there ends in exit 1 with nothing posted.
- Flips if: the hub needs to tell an outage apart from a defect. It would then get a code of its own.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Failure modes that must fail closed.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: the token check in a phase's input accepts GitHub's current token form (#146)

- Choice: a phase accepts a token of 20 to 4096 letters, digits, underscores, dots and hyphens. The stage 1 plan said 20 to 255 letters, digits and underscores, and is corrected.
- Why: GitHub changed the form of App installation tokens. One minted for this App on 2026-12-28, of which only the shape was looked at, had 390 characters, the `ghs` prefix, two dots and a hyphen. The planned check refuses it, so no review could have run.
- Rejected: matching the new form exactly, because GitHub says a token's text can change and should not be checked against a pattern. Dropping the check, because it keeps spaces, line breaks and control characters out of the Authorization header.
- Flips if: GitHub mints a token with another character in it. The phase then refuses its input, and nothing is posted.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: a head commit gets one review from the App (#146)

- Choice: a posting run refuses with `already-reviewed` when the App has any review on the head commit. A `COMMENT` counts, and so does a dismissed review. It applies to `phase-b` and, until it is retired, to `review --post`.
- Scope: the check reads the reviews of the pull request under review. The same commit in a second pull request gets a review of its own there.
- Why: the design reviews a head once, and an approval after `comment-only` mode needs a fresh push. A run after a post whose answer was lost must not add a second review. If a dismissed review did not count, anyone who can dismiss one could repeat the model on the same commit until it approved.
- Rejected: leaving `review` out until it is retired. The stage 1 plan puts the check in the pipeline both use, and an exception would leave the second review possible on the only path in use today.
- Cost: `review-merge` runs `review --post`, so a run that stops after the review was posted cannot be repeated on that head. It needs a new commit or a merge by hand.
- Flips if: that cost shows up often before the hub replaces `review`.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Topology and Failure modes that must fail closed.
- Drafted by: the agent that built it. Decided by: that agent, following the approved plan, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: phase B refuses a pull request that is not open, in comment-only mode too (#146)

- Choice: `phase-b` refuses with `not-open` whatever the repository's mode. `review` keeps its exception for a run with the `--comment-only` flag until that command is retired. The mode alone no longer opens it there.
- Why: the spec's failure table refuses there with no exception, and the hub reviews a pull request to get it merged.
- Rejected: dropping the exception from `review` as well. It is one condition, and a person can still use it to have a merged pull request reviewed afterwards.
- Cost: `review` on a closed pull request of a `comment-only` repository needs the flag, where the mode used to be enough.
- Flips if: the hub is asked to review merged pull requests.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Failure modes that must fail closed.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn. That `review` now needs the flag was the choice of the agent that built it, on the same terms.

## 2026-12-28: a diff that ends in a pure rename, a mode change or an empty file reads as cut (#146)

- Choice: when the last section of a diff is one of those three, its file is listed as uncovered, which withholds approval.
- Why: GitHub does not say where it stops writing a large diff. A binary file's section cut short looks exactly like one of the three, so the reviewer could approve a change it was never shown.
- Rejected: accepting those cuts and naming them in the code, because an approval on an unseen change is what the check is for.
- Accepted: one cut still passes, the one just before the note that a file's last line has no newline. What is left looks like any diff that ends in a changed line, and every changed line is shown.
- Cost: the operator merges such a pull request by hand, one that only moves files included. One of 1,054 past commits ends that way.
- Flips if: hand merges for moved files become common, or GitHub documents where it cuts a diff.
- Drafted by: coordinator, from a review finding. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: a local action folder with both action.yml and action.yaml fails the pin scan (#146)

- Choice: the CI pin scan reports a local action folder that holds both files at one commit, and does not read the second one.
- Why: GitHub reads `action.yaml` only when there is no `action.yml`. When one side of a pull request deletes the first and the other edits the second, the merge runs a file the scan never read.
- Rejected: scanning both files. It costs the same one extra request for each folder and more code, and no folder needs both.
- Cost: a repository whose CI calls such a folder at the base commit fails every review until the operator merges its removal by hand.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: the reviewer keeps its pinned CLI in a private folder on PATH (#146)

- Choice: the `claude` release stays pinned in code. The operator keeps a copy of it in a folder that comes first on `PATH` for the hub's process, and the refusal names the version found and the version needed.
- Why: the CLI on the operator's machine updates itself several times a week, so the installed copy soon fails the check. `PATH` is already handed to every child, so the version check and the model run use the same copy with no new setting.
- Rejected: a hub config key for the program's path, because it is one more value that can point the reviewer at another program. Accepting any newer release, because a release can change what a flag means.
- Cost: the operator replaces the copy each time the pin is raised.
- Flips if: the stage 2 container installs the CLI by exact version and checksum, as the design says.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: what a hub pass does when something cannot be read (#146)

- Choice: the pass follows the spec's failure table, which separates cases the stage 1 plan joins. An App or installation that cannot be read, or an installation not limited to selected repositories, stops the pass with an error. A repository that is not in the installation is reported as refused, and the others continue. A pull request whose draft state, checks, bindings or reviews cannot be read is skipped with the code `unreadable`, and the next pass tries it again.
- Added, because the table does not name them: any other failure to mint a token stops the pass too, a permission the installation has not accepted included. A repository whose pull requests cannot be listed is an error, and the others continue.
- Rejected: the plan's single rule, which stops the pass for a repository that is only missing from the installation. One entry added to the config too early would then stop the reviews of every other repository.
- The output line's `pr` is `null` on a line about a repository, where the plan has a number. A made-up number could be taken for a pull request.
- `event`, `counts` and `reviewId` are filled in only when a review was posted. A refused `phase-b` reports the event it would have posted, and an `APPROVE` on a refused line could be read as an approval.
- Cost: a pass whose only trouble is an unreadable pull request exits 0. The line says `unreadable`.
- Unproven: that GitHub answers 404 for a repository outside the installation. Its documentation lists that answer, and no live capture exists. Any other answer stops the pass.
- Flips if: an unattended hub needs its exit code alone to show an unread pull request.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, Failure modes that must fail closed.
- Drafted by: the agent that built it. Decided by: coordinator for the three cases of the table, the agent for the rest, as logged reversible defaults the operator may overturn.

## 2026-12-28: the hub keeps its run directories (#146)

- Choice: each review leaves a directory in the state directory with the model's answer and the stderr of both phases. The hub never deletes one. The operator does.
- Why: the log is the only place that holds the message behind a failed phase, because the hub's own output holds fixed codes alone.
- Rejected: deleting the directory after a posted review. It would remove the one record of what the model answered when a posted review looks wrong.
- Cost: model output about private repositories stays on the operator's disk until it is deleted by hand. The state directory is outside every checkout.
- Flips if: the stage 2 container runs unattended. It would then need a limit on their age.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: a deleted or moved linked issue is skipped (#146)

- Choice: a 410 for an issue the pull request closes skips that issue, as a 404 already does, and the review runs without it. So does a 301, and the redirect is not followed.
- Why: GitHub documents 410 for a deleted issue and 301 for one transferred to another repository. Taken as a failed read, either failed `phase-a` on every pass, and each of those failures used one of the repository's `dailyModelRuns`, until no other pull request there could be reviewed that day.
- Rejected: a refusal. `issue-forbidden` is not a refusal the store records, so the head would still use a run on every pass. Following the redirect, because the token is for one repository and would be sent to an address GitHub's answer chose.
- Cost: an issue read before it was deleted or moved is no longer seen by the next review. A moved issue may still hold a requirement, and the review does not say it was left out.
- Unproven: the 410 and the 301 themselves. They are GitHub's documented answers, and no live capture of either exists. A repository with its issues turned off may answer 410 as well, and its issues would then be skipped too. Only an administrator of the repository can delete an issue or turn them off. More people can move one: GitHub's documentation asks for at least moderate access to both repositories, below write access ([Transferring an issue to another repository](https://docs.github.com/en/issues/tracking-your-work-with-issues/administering-issues/transferring-an-issue-to-another-repository), read 2026-12-28).
- Flips if: an enrolled repository needs reviews to stop while its issues are turned off.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: a wrong bot user id ends the pass (#146)

- Choice: when GitHub credits a posted review to another account than `botUserId`, `phase-b` prints the code `wrong-bot-user-id` with its exit 1, and a `pass` stops there. The plan has one code, `phase-b-failed`, for every failure of `phase-b`.
- Why: with a wrong id the hub does not see the App's own reviews. A pass that went on posted on every ready pull request, and a later one could approve a head the first had rejected.
- Rejected: stopping the pass on every `phase-b-failed`. One pull request whose post always fails would then hold back the ones after it on every pass until the cap.
- Cost: every run started before the id is corrected still posts one more review.
- Flips if: an unattended hub starts passes by itself. It would then have to check the id before the first post.
- Drafted by: the agent that built it. Decided by: that agent, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: a hub log for what could not be read (#146)

- Choice: the message behind an `installation`, `not-installed`, `repo-name` or `unreadable` line goes to `runs/hub.log` in the state directory, and nowhere else. It is withheld when it holds part of anything the hub was handed in its secret frames, or of a token it sent.
- Why: `installation` alone covers four causes that need four different fixes, and the operator could not tell which one it was.
- Rejected: printing the message, because it can hold text GitHub sent. More codes, because GitHub's status is what tells the cases apart and each code would copy one.
- The repository's own name and GitHub's address are left out of the search for a secret. An email address or a listed term can share eight characters with them, and every message would then be withheld.
- Cost: the file grows until the operator deletes it. A term that is an ordinary word withholds a message that uses the word.
- Drafted by: coordinator. Decided by: coordinator for the log, the agent that built it for its form, as logged reversible defaults the operator may overturn.

## 2026-12-28: a repository spelled in another letter case is refused (#146)

- Choice: the hub compares the name GitHub gives for a repository with the one in the config, and prints `repo-name` with the status `refused` when they differ. The plan has no such code.
- Why: GitHub answers for a repository in any letter case, so selection passed. `phase-a` compares the exact name, so it refused on every pass and used a model run each time.
- Rejected: taking GitHub's spelling in place of the config's. The config is the operator's, and other checks look entries up by the exact name.
- Drafted by: coordinator. Decided by: the agent that built it, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-28: the hub starts `claude` for its version check (#146)

- Choice: `pass` and `pr` start `claude --version` once, before the first request to GitHub, with the allowlisted environment, in an empty directory and with no pull request text. The spec's rule I2 says the process that holds the App key never starts `claude`, and the hub holds the key by then.
- Why: a release other than the pinned one should stop a pass before a token is minted or a model run counted. The plan puts the check in `preflight()` for that reason. `phase-a` checks again for itself.
- What I2 keeps apart is still apart. No model runs in the hub or on anything the hub holds, and the hub has read nothing from GitHub when the check runs.
- Rejected: leaving the check to `phase-a` alone, because each pull request would then use up a counted run to find the same problem. Checking before the secrets are read would keep the rule to the letter, and is left out because the plan names `preflight()` for it.
- Cost: the program found as `claude` on the operator's `PATH` runs under the same account while the hub holds the key. `phase-a` starts the same program, but holds no key.
- Flips if: the spec's rule is to hold to the letter. The check then moves in front of the read of the secrets.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, I2.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: a hub refusal names an App by its key in the config (#146)

- Choice: refusals about an App's id or key name the App as the config does, and `refs` prints the same name. The README has the operator pick names that are fit to print.
- Why: with several Apps the operator has to know whose secret is wrong, and the secret frames carry that name anyway.
- Rejected: the App's position in the file, as the config reader prints it. The operator's script knows the frames by name.
- Cost: the plan says a refusal never quotes a config value, and this is the one exception.
- Drafted by: coordinator. Decided by: coordinator, as a logged reversible default the operator may overturn.

## 2026-12-28: review-merge runs the review through the hub (#146)

- Choice: `review-merge` starts `hub.ts pr` and decides on the one line it prints. The stage 1 plan does not name this caller of the single-process `review` command, so deleting that command as planned would have broken every merge through the tool.
- Rejected: keeping `review` for `review-merge` alone, because the process that reads pull request text would then still hold the App key on the one path that merges. A second output format for merges, because the hub's line already holds what the decision needs.
- The merge decision no longer looks at whether the reviewer ran or whether verification passed, because the line does not say. An `APPROVE` implies both. `computeEvent` in `tools/pr-review/verdict.ts` is the only code that returns one: it answers `COMMENT` first for a reviewer without valid findings, and returns `APPROVE` only when the verification state is the literal `passed`. `runReview` in `tools/pr-review/pipeline.ts` can only lower the event after that. `test/publish-merge-decision.test.ts` and `test/pr-review-verdict.test.ts` hold it to that.
- `review-merge` takes a run as having posted nothing only when the hub did not start, when its line says `refused` or `skipped` beside exit 0 or 2, or when it exited 2 with no line. The hub prints a posted review's line before anything can stop it, closing the store included. Every other end is reported as a possible write.
- A line that is not about a posted review may have no head, when none was read, or another head beside the code `expect-head`. Taking either as unreadable would report a possible write where the hub says there was none.
- The publish config keeps the names `keyCommand` and `policyFile`, although the first now prints every secret, because fewer edits to the operator's file are worth more than better names. `appId` goes and `stateDir` is new.
- Known cost: a head the App already reviewed is skipped as `already-reviewed`, so `review-merge` cannot merge a pull request that a hub pass reviewed first, even when that review approved it. It needs a new commit, or the operator merges it by hand.
- Open question for the operator: whether `review-merge` should accept an `APPROVE` the App posted on the same head in an earlier run.
- Known cost: `harness.pin` in the hub config must name the commit the reviewer checkout is at, and `review-merge` needs that checkout at the head of the default branch. The operator edits the pin each time the checkout moves.
- Known cost: a publish config that still holds `appId` refuses every publish command, not only `review-merge`, and the earlier version refuses one without it. So the checkout and that field change together.
- Unproven: no live run has gone through the hub, so neither has a merge. The operator's setup has to change first (`tools/pr-review/README.md`, "Moving the operator's setup to the hub").
- Flips if: the operator wants merges to go on before the hub's setup is done. The earlier `review-merge` would then have to stay until it is.
- Drafted by: coordinator. Decided by: coordinator for the move and what it keeps, the agent that built it for the rules on the line's head, as logged reversible defaults the operator may overturn.
- Later (2026-12-29): the hub has posted live reviews in `comment-only` mode, on pull request #382. No merge had gone through it when this line was written.

## 2026-12-28: the single-process review command is gone (#146)

- Choice: `review` and `snapshot` are deleted from `tools/pr-review/cli.ts`, with `--key-stdin`, `--app-id`, `--terms` for a review, and the two options of `runReview` only they used. `hub.ts` is the only process that reads an App key.
- Why: both commands read the pull request's text in the process that held the key. Keeping them beside the hub would leave the old way open to every script that still knows it.
- Rejected: keeping `snapshot` as a smoke test of a new App installation. It minted a token that can post and read the pull request with it, which is what the split ends.
- `premerge` has no default repository any more. A forgotten `--repo` would have checked this repository's pull request of the same number, and passed or failed on the wrong one. The constant that named this repository now sits in `tools/publish`, whose origin check is its last use.
- Cost: the first test of a new installation is a `pr` run in `comment-only` mode, which uses a model run and posts a `COMMENT`. No command shows a review without posting it any more, except the offline acceptance harness.
- Cost: nothing posts on a closed or merged pull request any more. The exception for the `--comment-only` flag went with the command.
- Cost: any script that still runs `review`, or `premerge` without `--repo`, ends in a usage error.
- Flips if: the operator needs reviews of merged pull requests.
- Spec: `docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, I1.
- Drafted by: the agent that built it, from the approved plan. Decided by: operator, with the plan. The two options of `runReview` and their tests went on that agent's choice, as a logged reversible default the coordinator or operator may overturn.

## 2026-12-29: the hub may approve pull requests in this repository (#146)

- Choice: this repository's entry in the operator's hub config moves from `comment-only` to `post`, so a review can approve or request changes.
- Evidence: two comment-only reviews on pull request #382 posted under the right account, and a second run on the same head was skipped as `already-reviewed`. Neither review could have approved, because that pull request edits files the checks cannot vouch for. No approval had come through the hub when this was decided.
- Rejected: more comment-only reviews first. `review-merge` never merges on a comment, so every merge would have stayed a merge by hand.
- Cost: a wrong approval can now merge a change outside the protected paths. Setting `mode` back is one line, but a merge made in the meantime has to be reverted.
- Flips if: the hub approves a pull request it should not have.
- Plan: `docs/superpowers/plans/2026-11-13-portable-pr-review-stage-1.md`, Task 21.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-29: the sandbox comes first, and the tools move when a third repository needs them (#146, #236)

- Choice: `Cringely/agent-gate` exists now and starts with the sandbox. The reviewer and the publish tool stay here and serve both repositories. They move there when a third repository is to be reviewed.
- Why: the move adds no feature, and no repository outside these two needs the tools today. The sandbox closes a gap that is open now.
- Rejected: moving the tools first, as the 2026-12-24 entry had it. That is two owned pull requests here and a swap of the pinned clone, before any sandbox work starts.
- Cost: until the move, a sandbox change and the publish tool it calls live in two repositories, so a change that needs both takes two pull requests.
- Flips if: a third repository needs the reviewer before the sandbox is done.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-29: agent-gate is public (#146)

- Choice: the new repository is public.
- Why: the merge rules need it. A private repository on GitHub Free has no rulesets or branch protection (`docs/superpowers/specs/2026-11-11-portable-pr-review-design.md`, the live 403 of 2026-11-11).
- Cost: nothing about the operator's machines can be written there. Host names, addresses and VM IDs stay in a config file outside every checkout.
- Flips if: the sandbox needs files that must not be public, or the account moves to a paid plan.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-29: the PStack pilot runs until the sandbox is built (#368)

- Choice: the pinned PStack copy stays until the sandbox is built, and so does the 2026-12-24 exception for agents that follow its text while holding the operator's login. Both cover the sandbox work in `agent-gate`. Tasks the coordinator started count toward the trial, not only those from a session the operator started.
- Why: nearly all of the reviewer split ran from coordinator-started sessions, so the first rule would have left almost nothing to judge.
- Accepted risk: the one the 2026-12-24 entry names, for longer and in a second repository.
- Rejected: uninstalling it now.
- Ends with: the sandbox build. Keeping PStack after that needs a new ruling.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-29: rules for the pull requests of the sandbox (#236)

- Choice: a sandbox pull request's own check runs in the sandbox and both suites in CI, never on the workstation before the merge. Its commit message is the subject only.
- Why: running the suites on the workstation would run a change that nobody has read. The runner writes the reason into the pull request body.
- Choice: a session that holds the operator's logins opens neither the runner's folder of runs nor the diff of such a pull request. Nothing enforces that here.
- Choice: `test/workflow-secrets.test.ts` holds that no workflow asks for a secret, a wider token or another event than a push or a pull request. A sandbox branch is in this repository, so its workflows run a worker's change with what a workflow is given.
- Rejected: a list of what a workflow may not hold, because the next form would be open. The test names what it may hold, and a workflow that needs more changes the test.
- Accepted: a green check shows little against hostile code, because the code under test runs together with the test. Reading the change is what counts, and `CONTRIBUTING.md` says so.
- Choice: `tools/publish/` is an owned path now. The sandbox is a second caller of it, and it holds the operator's GitHub token.
- Drafted by: worker agent. Decided by: coordinator, as reversible defaults the operator may overturn.
