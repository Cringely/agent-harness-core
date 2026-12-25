# PStack pilot: running two builds on a full stack (#368)

**Status:** revision 2. The operator approved revision 1 on 2026-12-23. Revision 2 applies an independent review and a full read of the files, done before anything was installed. The operator confirmed revision 2 on 2026-12-24, with an exception for the pilot only that lets agents following PStack's text hold the operator's GitHub login (`docs/decision-log.md`). It was installed for this repository on 2026-12-24. On 2026-12-22 the operator chose to run the sandbox build on a full stack rather than borrow three texts from one. PStack as the stack is a coordinator call.

**Source:** `cursor/plugins` at `d2859bfcc27bfc1c78e53ec5c59d8a6afea225ac`, folder `harness/pstack/claude-code`, version 0.15.51, MIT. Every file that ships was read in full by agents with no shell. They found no hidden text, hooks or servers. The rest of the folder does not ship.

## Intent

Find out whether PStack makes real builds better here, using it as the lead workflow and not as a few borrowed tips. Existing safety rules stay in force.

## Approaches

| Option | Trade-off | Outcome |
|---|---|---|
| **A. PStack leads, from a pinned and edited local copy** | A real trial of its workflow. We maintain a small set of edits | **Recommended** |
| B. PStack installed unedited | Less work. It merges without asking, and tells workers to add no review | Rejected |
| C. GStack leads | More tooling. Setup runs its own programs, adds hooks to user settings, and its `ship` skill adds AI attribution | Wait for the sandbox |
| D. All stacks at once | Competing planners and reviewers, and no way to tell which one helped | Rejected |

## Order of work

1. **Prepare PStack:** pinned copy, edits, checks, then install for this repository only.
2. **Reviewer split (#146 stage 1, Part A, Tasks 1 to 21).** The operator ruled that this lands before the first sandbox pull request. It is TypeScript work with an approved plan, so it suits a first trial. Parts B to D are not needed for the split and stay in #146.
3. **Agent sandbox (#236).** Its credential test can run alongside step 2. Its first pull request waits for step 2.

## How it is installed

- **Allowlist.** 25 of the folder's 629 files are copied: the core skill, its worker rules, three playbooks (Feature, Bug fix, Opening a PR), `architect`, `interrogate`, `typescript-best-practices`, twelve principles, one agent, the Claude Code adapter, the manifest and the license. A file left on disk can be followed even when its skill is switched off, so unwanted files are absent rather than disabled. That includes `setup-pstack`, `arena`, every merge or autopilot playbook and every script.
- **Build script.** It takes each file from the pinned commit, applies the edits, and records a hash for each result. It fails if an edit no longer fits, or if merge, push or missing-file instructions remain.
- **Location.** The copy sits outside every repository and is registered as a local-folder marketplace at local scope, for this repository only.
- **Drift check.** Claude Code loads such a plugin straight from its folder, so an edit there goes live at the next session. The hashes are checked at every session start. The check warns the session and the operator. It cannot stop the plugin loading, and an agent that edits the check itself could fake a pass.
- **Sessions start in the main clone.** On Windows a worktree reads its own local settings, so a session started inside one would not have the same plugins or deny rules.
- **The operator starts it** by typing `/pstack:poteto-mode`. The model cannot start it, so a session without that command does not count toward the trial.

## Safeguards checked first

The publish tool's clone and config were missing on the operator's machine, and the main clone's installer predated the deny rules. Both were fixed on 2026-12-24, using a clean clone at `~/.claude-publish/tool` as the installer source. Checked live: `gh pr create` is refused in Bash and PowerShell, `gh pr merge` is refused with a token prefix, and the publish tool refuses a body with an attribution line. A test session showed PStack loading from the checked folder, Superpowers and the GitHub plugin absent, and the drift check running. A second connected tool that can start shell processes is denied for the same reason as the GitHub plugin.

## Where PStack and the existing rules disagree

Each row becomes an edit to the local copy, because its workers are told that a brief overrides their rules only when it says so explicitly.

| PStack says | This repository does |
|---|---|
| Merge green work, and open pull requests with `gh pr create` | Publishing and merging go only through the publish tool. Workers commit and never push |
| Every agent, reviewers included, reads its worker rules first | Only `poteto-agent` reads them. They would lower a reviewer's bar |
| Use any connected tool and act on outside services without asking | Only tools the task names. Outside writes need the operator |
| Search the disk for its newest copy | Removed. It could load an unedited one |
| Reopen the design with competing builds | The approved plan's shapes, tests and Global Constraints win |
| Fix every similar fault found | Fix within the task and report the rest |
| Act without asking, except for force-push, deploys, data deletion and customer messages | The confirmation list in `change-management.md` also applies, including firewall, network and production config changes |
| Workers never ask a person anything | Workers still do not ask. They stop and report to the coordinator when the confirmation list applies |
| Add no check or review beyond the brief | Independent review stays. Security-bearing tasks get one before the next task starts |
| Strip comments before review | Skipped. Comments here record why a safeguard exists |
| Delete-by-default cleanup from a second plugin, `cursor-team-kit` | Skipped. That plugin is not installed |
| Its own model for each role, including Fable for reviewing code | The tiers in `agent-usage.md` |
| Its own pull request layout | The `publish` skill's layout, plus the required `Docs:` line. No AI attribution |

Superpowers is switched off as a whole plugin in this repository during the pilot, through local settings. Its skills cannot be switched off one by one, and its session-start text would tell agents to use its workflow. The GitHub plugin is off too, because the deny rules do not cover its merge and push tools. This is a temporary exception to the account rule that plans run through Superpowers, and to the line in the #146 plan that names its skill. The substance stays: a fresh agent for each task, and review between tasks. PStack's edited Bug fix playbook and two verification principles stand in for the Superpowers skills. They are thinner.

## How a task runs

1. The coordinator takes the next task from the approved plan and follows PStack's Feature playbook.
2. PStack's `architect` step checks the planned shape against the code. The plan's exact names and tests win unless the plan is shown to be wrong.
3. A fresh `poteto-agent` in its own worktree writes the code.
4. `interrogate` runs on Tasks 3, 4, 14, 16, 17 and 18, which handle tokens, the App key or posting. Its agents try to break the change by running code, so they use fakes, hold to their own worktree, and never touch a live account. Findings that cannot be run safely are listed as unproven and go to the coordinator and the `adversarial-reviewer`.
5. `task-reviewer` gives the independent verdict on every task, without seeing PStack's findings. The tasks in step 4 also get an `adversarial-reviewer`.
6. The App reviewer remains the merge gate. Part A edits owned paths, which the publish tool will not merge past, so the operator merges those pull requests.

Task 2 goes first as a smoke test. Task 1 needs a scratch public repository that the operator approves.

## Is it worth keeping?

Recorded for each task in a local log, never in a pull request, where the App reviewer treats such text as steering. The operator decides what goes on #368:

- defects PStack caught before `task-reviewer` or the App reviewer did
- defects those reviewers still found
- decisions it changed
- rework rounds, agents used and elapsed time

There is no matched build without PStack, so this shows whether it helped, not by how much. The suggested bar for keeping it is at least three correctness or security defects caught before `task-reviewer` saw them, with no safeguard bypassed. The operator decides at the end of the reviewer split.

**Stop early** if it bypasses a safeguard once, or if two tasks in a row need rework that the operator puts down to its instructions. After each task the coordinator compares the repository's recent GitHub activity with what was published on purpose, because a bypass through `gh api` leaves no local refusal.

**Rollback:** uninstall the plugin, remove its marketplace, restore the backed-up local settings, and delete the local copy.

## Limits

- PStack's text steers agents that hold the operator's access, because the sandbox does not exist yet. The pin, the full read and the edits lower that risk. They do not remove it.
- The first build is the security reviewer itself, written by agents that follow third-party text. The extra reviews in steps 4 and 5 are the answer to that.
- The edits are instructions, not enforcement. Deny rules catch common direct commands and miss `gh api`, comment and edit commands, and shell wrappers. Git hooks catch identity, secrets and attribution. Rulesets hold CI and block force-pushes to master, but an agent shell could still run an administrator merge. Nothing enforces the confirmation list, independent review or comment rules.
- Other workflow plugins (Ponytail, Caveman) stay on, so they may affect the result.

## Left to the builder

- Exact wording of each edit.
