# PStack pilot: running two builds on a full stack (#368)

**Status:** approved by the operator on 2026-12-23. On 2026-12-22 the operator chose to run the sandbox build on a full stack rather than borrow three texts from one. PStack as the stack is a coordinator call.

**Source:** `cursor/plugins` at `d2859bfcc27bfc1c78e53ec5c59d8a6afea225ac`, folder `harness/pstack/claude-code`, version 0.15.51, MIT. The core workflow, worker rules, Claude Code adapter and main build playbook were read in full. Other files were screened or not read. Nothing has been installed.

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

- A copy of the plugin folder at the pinned commit, kept outside every repository and registered as a local-folder marketplace. It changes only when someone moves the pin.
- Enabled for this repository through local settings, not for the whole account and not committed.
- A script makes the copy, checks each file against the pinned commit, applies the edits below and records a hash of the result. It refuses if an edit no longer fits.
- Every file is read before install, including the 13 or so skills and the playbooks not yet opened. A finding that breaks a rule in `security.md` stops the install.
- `setup-pstack` is not run. It writes a rule file that loads into every project and would be picked up by the account export. Its bundled scripts are not run either.

## Where PStack and the existing rules disagree

Each row becomes an edit to the local copy, because its workers are told that a brief overrides their rules only when it says so explicitly.

| PStack says | This repository does |
|---|---|
| Merge green work, and open pull requests with `gh pr create` | Publishing and merging go only through the publish tool. Its shipping, babysit and autopilot playbooks are removed |
| Act without asking, except for force-push, deploys, data deletion and customer messages | The confirmation list in `change-management.md` also applies, including firewall, network and production config changes |
| Workers never ask a person anything | Workers still do not ask. They stop and report to the coordinator when the confirmation list applies |
| Add no check or review beyond the brief | Independent review stays. Security-bearing tasks get one before the next task starts |
| Strip comments before review | Skipped. Comments here record why a safeguard exists |
| Delete-by-default cleanup from a second plugin, `cursor-team-kit` | Skipped. That plugin is not installed |
| Its own model for each role, including Fable for reviewing code | The tiers in `agent-usage.md` |
| Its own pull request layout | Its headings are used, plus the required `Docs:` line. No AI attribution |

Superpowers' planning and build skills are switched off in this repository during the pilot, so two systems do not both direct the work. Its debugging and verification skills are covered by PStack's own. This is a temporary exception to the account rule that plans run through Superpowers. The substance of that rule stays: a fresh agent for each task, and review between tasks.

## How a task runs

1. The coordinator takes the next task from the approved plan and follows PStack's Feature playbook.
2. PStack's `architect` step checks the planned shape against the code. The plan's exact names and tests win unless the plan is shown to be wrong.
3. A fresh `poteto-agent` in its own worktree writes the code.
4. `interrogate` runs on security-bearing tasks. It keeps only findings proven by running something.
5. `task-reviewer` gives the independent verdict. The App reviewer remains the merge gate.

## Is it worth keeping?

Recorded for each task, in the pull request or issue:

- defects PStack caught before `task-reviewer` or the App reviewer did
- defects those reviewers still found
- decisions it changed
- rework rounds, agents used and elapsed time

There is no matched build without PStack, so this shows whether it helped, not by how much. The operator decides at the end of the reviewer split whether to continue with it for the sandbox.

**Stop early** if it bypasses a safeguard once, or if two tasks in a row need rework caused by its instructions.

**Rollback:** disable the plugin, turn the Superpowers skills back on, and delete the local copy.

## Limits

- PStack's text steers agents that hold the operator's access, because the sandbox does not exist yet. The pin, the full read and the edits lower that risk. They do not remove it.
- The edits are instructions, not enforcement. The publish tool, deny rules, Git hooks and repository rulesets are what enforce them. The deny rules are missing from the operator's main clone today, so the installer is run there before the pilot starts.

## Left to the builder

- Exact wording of each edit, and where the script lives.
- How the Superpowers skills are switched off without affecting other repositories.
