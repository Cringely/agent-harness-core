# tools/publish

This is the route by which agents file issues, open and edit pull requests, and review and merge them (#274). Every command runs a fixed list of gates and fails closed: a missing dependency, a missing config field or an unreadable input refuses rather than skips. It is repository tooling like `tools/pr-review/`, which it reuses for the identity matcher, the severity lists and the checkout-state probe. It is not part of core, and nothing under `install/` copies it.

## Running it

```
bun --cwd <home>/.claude-publish/work <absolute path>/tools/publish/cli.ts <command> ...
```

In an installed project the publish skill does not take `<absolute path>` from the sidecar's `coreRepo` as it stands. It first runs `.claude/skills/publish/resolve-core.ts`, which prints the cli path only when the real path of `coreRepo` sits outside the project and is listed in the per-user checkout allowlist (`~/.claude/harness-core-checkouts` under `USERPROFILE`, or `HOME` when it is unset, and not moved by `HARNESS_CORE_ALLOWLIST`, since a session able to set those variables can already register hooks), and refuses otherwise, including for a relative, UNC or device-path `coreRepo`. When `coreRepo` is the project itself, as in this repository's self-install, it prints the cli of the pinned clone at `~/.claude-publish/tool` instead, only when that clone exists outside the project and holds `tools/publish/cli.ts`, and refuses naming that clone otherwise.

The `--cwd` is not optional. Bun loads `bunfig.toml` and `.env` files from the working directory before any code runs, and this process holds a GitHub token and, for `review-merge`, streams the reviewer's secrets, the App's key among them. Measured on Bun 1.3.14 on 2026-10-06, a `bunfig.toml` preload and a `.env` in the launch directory both stayed unloaded under `bun --cwd <other dir>`, so `--cwd` moves the load to the work directory. `tools/pr-review/cli.ts` carries the same rule (BUN-CWD) and meets it with a shell `cd`. The flag does the same job without one, which lets a single plain command run from an isolated worktree.

The work directory must hold no `bunfig.toml` or `.env*` file and sit outside every git work tree. Other files in it are not checked. The tool refuses to run from anywhere else, and refuses when the directory holds either file. The work-tree check runs `git rev-parse --is-inside-work-tree` with every variable git reads to find or redirect a repository removed from its environment (the list in the next paragraph), since such a variable can make git answer "not a git repository" without searching the directory's parents. It passes only on git's own answer after that search, with a non-zero exit. Any other answer, a killed probe or a missing git refuses.

Every child process the tool starts, git, gh, the key command, the reviewer's hub and `premerge`, gets an environment without the inherited GitHub token variables and without `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_CEILING_DIRECTORIES`, `GIT_DISCOVERY_ACROSS_FILESYSTEM`, `GIT_CONFIG`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS` or any `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`, matched without case (`tools/publish/exec.ts`). Each git call names its directory with `-C`. git exports `GIT_DIR` inside every hook, and inherited from one it would make the origin and checkout-pin checks read whichever repository it named.

## Setup

Local configuration lives in `~/.claude-publish/config.json`, outside every repository. Placeholders only:

```json
{
  "owners": {
    "<owner>": { "gitName": "...", "gitEmail": "...", "ghUser": "..." }
  },
  "reviewers": {
    "<owner>/<name>": {
      "keyCommand": ["pwsh", "-NoProfile", "-File", "<absolute path>/print-hub-frames.ps1"],
      "keyCommandEnv": { "OP_BIOMETRIC_UNLOCK_ENABLED": "false" },
      "checkout": "<absolute path to a dedicated clone of agent-harness-core>",
      "termsFile": "<absolute path to the personal-term list, outside every checkout>",
      "policyFile": "<absolute path to the reviewer's hub config, outside every checkout>",
      "stateDir": "<absolute path to the hub's state directory, outside every checkout>"
    }
  }
}
```

Every field is validated and a missing one refuses. `policyFile` and `stateDir` are needed only by `review-merge`, and the other commands run without them. An entry that still holds `appId`, from before the hub, refuses every command until the key is removed: the App's id is one of the secrets `keyCommand` prints now. Values are never printed, because a value here is an identity, a secret reference or a machine path. Each owner entry names the git author and the gh account every command for that owner uses. The tool refuses when none is configured, and it never falls back to the active gh account or to git's own configuration.

The reviewer checkout must be a clone of agent-harness-core, the repository this tool comes from, never of the repository under review, whichever repository the entry is for. The reviewer's hub reads the App's key and `premerge` runs with the owner's token, so a clone of the reviewed repository would hand both to whatever anyone who can write to its default branch had put there. `review-merge` never fetches or moves this checkout. It refuses unless the checkout is clean and at exactly `--tool-head`, the pin described under "Run it from a dedicated clone".

`termsFile` is the personal-term list `premerge` reads (`tools/pr-review/README.md`, "Premerge hygiene check"), usually the file the local git config `harness.personalTermsFile` names. `review-merge` runs `premerge` before every merge, so a reviewer entry without it refuses. The hub does not read this file. It takes its own list of terms from the secret `publicScanRef` names ("The public-repository scan" in the same README).

`policyFile` is the hub config and `stateDir` the directory that holds the hub's store, its `--config` and `--state` (#146, `tools/pr-review/README.md`, "The hub config" and "The hub"). `review-merge` passes both for every repository, agent-harness-core included, and refuses before anything runs when the entry lacks either. The hub config needs an entry for the repository, whose name the hub compares exactly. An entry with `mode` set to `comment-only` only ever gets a `COMMENT`, which `review-merge` never merges. Whatever the repository, the reviewer still runs from agent-harness-core's own `hub.ts` at the pin, never from code in the other repository.

**What has to change before `review-merge` works.** A setup made for the reviewer before the hub does not work with it. The ordered list of what the operator changes is in `tools/pr-review/README.md`, "Moving the operator's setup to the hub". It says which steps `review-merge` checks. It does not check the App's permissions beforehand (it exits 4 without them) or that the first run was made in `comment-only` mode. Once this checkout moves to a version with the hub, every command refuses until `appId` is out of the config, `issue create` and `pr create` included, so change both together.

### The key command

The key command prints everything the hub reads on stdin: each secret `hub.ts refs` lists, the App's id and key among them, in the frames `tools/pr-review/README.md` describes ("The secrets"). A command that prints only the key makes the hub refuse. `review-merge` hands its output to the hub as a byte stream and never holds it.

It fetches its own credential. The config file is plain text, so `keyCommandEnv` carries only non-secret settings: it accepts `OP_BIOMETRIC_UNLOCK_ENABLED`, `OP_ACCOUNT` and `NO_COLOR` (`KEY_COMMAND_ENV_NAMES` in `config.ts`) and refuses every other name. A name pattern cannot tell a session key such as `BW_SESSION` or `OP_SESSION_<account>` from a setting, so nothing outside that list is passed through.

Where the secrets sit behind a 1Password service account, `op` reads that account's token from `OP_SERVICE_ACCOUNT_TOKEN`. The key command is then a wrapper script, kept outside every repository, that decrypts the token into its own environment and runs `op read` for each secret. The token exists only in that process and its `op` children. The Windows form, placeholders only, with the token saved once by `Read-Host -AsSecureString | Export-Clixml <token file>` (DPAPI, readable only by the same user on the same machine):

```powershell
$ErrorActionPreference = 'Stop'
$secure = Import-Clixml '<absolute path to the token file>'
$env:OP_SERVICE_ACCOUNT_TOKEN = [System.Net.NetworkCredential]::new('', $secure).Password
# From here: one op read for each line hub.ts refs prints, each secret between its frame lines, its bytes unchanged.
```

## Commands

```
issue create  --repo <owner/name> --title <t> --body-file <abs path>
issue edit    --repo <owner/name> --issue <n> [--title <t>] [--body-file <abs path>]
pr create     --repo <owner/name> --base <branch> --head <branch> --title <t> --body-file <abs path> [--closes <n,n>] [--draft]
pr edit       --repo <owner/name> --pr <n> --base <branch> [--title <t>] [--body-file <abs path> [--closes <n,n>]]
review-merge  --repo <owner/name> --pr <n> --tool-head <commit> [--closes <n,n>] [--allow-admin --admin-reason-file <abs path>] [--method merge] [--checks-timeout-min <1-180>]
```

Each line follows the `bun --cwd <home>/.claude-publish/work <absolute path>/tools/publish/cli.ts` prefix. `USAGE` in `tools/publish/cli.ts` is the source, and `help` prints it. A body comes only from a file, never from an argument or stdin.

Exit codes:

- **0** means done.
- **2** means refused, with nothing new published. The message names a class of problem and never the text that tripped it.
- **1** means a usage or runtime error.
- **4** means `review-merge` stopped, by a refusal or an error, after it had already written to GitHub. The message opens with `already written to GitHub:` and lists each write in order (the App review, the bypass reason comment, the merge), then the cause. Look at the pull request before running again. When the App's review is on the list, a second run on the same head refuses at step 7, because a head gets one review ("A head the App already reviewed" below), except after `wrong-bot-user-id` (below). Push a new commit first, or finish the merge by hand under the rules in CONTRIBUTING.md.

The hub posts the App's review at step 7 below. These ends of its run cannot have posted one, and `review-merge` then exits 2:

- The hub or the key command did not start.
- The hub exited 0 or 2 and its line says `refused` or `skipped`. The message names the line's code (`tools/pr-review/README.md`, "The hub").
- The hub exited 2 and printed no line. The message repeats the reason the hub gave on stderr.

Any other end may have, so every `review-merge` stop from there exits 4, never 2 or 1: a hub that exited 1 or ran out of time, a line that does not parse or is about something else than was asked, a key command that failed beside a hub that exited 0, and an unexpected throw included. The list says that a review may be posted, or, when the hub's line said so, that it is. The code `wrong-bot-user-id` says so too: the review was posted under another account than `botUserId` names in the hub config. The hub cannot see that review, so a second run would post another. Correct `botUserId` first. A hub that ran out of time was killed, and a phase it had started may still be running and post. Look for a review on the pull request and for a leftover `hub-store.lock` in the state directory before you run again ("After a crash" in the reviewer's README).

## Create and edit gates

`issue create`, `issue edit`, `pr create` and `pr edit` run these gates in this order, cheapest and most local first, and call gh to publish only after every one has passed. The order is the one in the header of `tools/publish/publish.ts`.

1. The body file reads and is not empty.
2. The config names an identity for the repository's owner.
3. The identity scan loads, with a declared name and the claude CLI's account email. Title, body and head branch carry no identifying string, session link or attribution line, and no replacement character or control character other than tab, line feed and carriage return. A body file is read as UTF-8, so a UTF-16 file (what Windows PowerShell 5.1 writes with `>` and `Out-File`) is refused rather than scanned as text no pattern matches. Save bodies as UTF-8.
4. The closing keywords equal `--closes`, and an issue declares none. A pull request's title counts with its body, because the merge commit carries the title and a keyword in any commit message reaching the default branch closes its issue.
5. gh is present and holds the configured account's token.
6. Closing keywords appear only on a pull request into the default branch.
7. Both branches exist on the remote (`pr create`), or the pull request's base is the `--base` given (`pr edit`).

## review-merge

`review-merge` waits for CI, runs the App reviewer, and merges only on what the merge rule allows. Its steps, in the order of the header of `tools/publish/review-merge.ts`:

1. The config names an owner identity. This tool's own checkout is clean, cloned from agent-harness-core (a fork's origin refuses, since a fork's default branch is not reviewed code), and at `--tool-head`, and `--tool-head` is agent-harness-core's default branch head, because the code that holds the token and makes the merge decision must be reviewed code.
2. The config names a reviewer for the repository, with a `policyFile` and a `stateDir`. With `--allow-admin`, the reason file reads and passes the same text gates as a body. The reviewer checkout holds `tools/pr-review/hub.ts` and `cli.ts`.
3. The pull request is open, not a draft, from this repository, and into the default branch. Its head is pinned here as the head to review.
4. Closing keywords in the title, the body and every commit message equal `--closes`. The merge commit's subject and body, built from the title and body, pass the identity, session-link and attribution scan that a published body passes. Both run early so a refusal costs no model run.
5. `gh pr checks --watch` runs, bounded by `--checks-timeout-min`. Then every check must have succeeded on the pinned head, which must not have moved.
6. The reviewer checkout must be cloned from agent-harness-core, never from the repository under review, and be clean and at exactly `--tool-head`. It is never fetched or moved here.
7. The reviewer's hub (`hub.ts pr`) runs from the work directory, outside every checkout, with its secrets piped from the configured key command, `--config`, `--state` and `--expect-head` pinned. It runs the review in two processes of its own, posts it and prints one line. The line counts only when it is exactly the hub's own form, for this repository, pull request and head. `review-merge` prints its status, its event and the number of findings in each severity.
8. The pull request is read again, waiting out an `UNKNOWN` merge state, and the closing-keyword audit repeats. Every run then reads what tells whether the change touches a code-owned path: CODEOWNERS at the default branch head (the base, never the pull request's head, which the pull request could edit) and every file the merge changes, with a rename under its old path and its new one. Those files come from the test merge GitHub builds for the pull request, compared with that same base head. The test merge's parents must be exactly that base head and the reviewed head. With `--allow-admin`, what the bypass also needs is read next: the pull request's reviews, the default branch's active rules and classic protection, and the head's check runs. Then the merge rule rules. An ownership read that fails refuses the merge. A failed read of the bypass-only data refuses the bypass and nothing else.
9. `premerge` runs from the reviewer checkout on the pinned head, with `--closes`, the owner identity and the configured `termsFile`, and must print `PREMERGE OK` for this pull request and head. It checks what the diff does not carry: closing references GitHub links outside the text, every commit's author and committer, and personal terms in commit messages, title and body. Its channel lines are logged. CONTRIBUTING.md requires it for a bypass merge, and it runs before every merge here.
10. Step 8 runs again in full on fresh reads, because `premerge` can take up to 10 minutes. A request for changes, a rule or CODEOWNERS change, a failed check, a changed merge state or a moved base or head in that time is seen here. A plain merge reads no reviews or rules itself, so a change to those shows only through GitHub's merge state. Nothing is merged unless this second decision is also a merge, of the same kind (plain or bypass), and the title and body equal the ones step 8 read. The merge commit's subject and body pass the step 4 scan again on this last read, because they are written into the default branch's history, where no push hook sees a commit GitHub writes and only a history rewrite removes them.
11. For an administrator-bypass merge, the reason is posted as a pull request comment. It is the last write before the merge, after every check that can refuse, so a refused bypass leaves only the App review behind. A merge that fails after the reason is posted exits 4 with a message naming the review and the reason comment. Then `gh pr merge` runs with `--match-head-commit` and an explicit `--subject` and body built from that audited title and body, so the merge commit never carries GitHub's default message built from whatever the pull request says at merge time.
12. The merge is confirmed, and the issues GitHub links the merged pull request to close (`closingIssuesReferences`) must be exactly `--closes`. A mismatch, a list that cannot be read, or a failed read of the merge itself exits 4 with a message naming the merge: the merge has already happened, so the tool reports it and undoes nothing.

The merge rule, from the header of `tools/publish/merge-decision.ts`, is a pure function of the hub's line (its status, event, head, finding counts and review id) and the pull request's state, which includes CODEOWNERS at the base commit and the files the merge changes, and under `--allow-admin` the reviews, the base branch's rules and the check runs. It is applied twice, before and after `premerge`. No model prose is parsed. A pull request merges only on the App's `APPROVE`, which the reviewer's code gives only when the reviewer produced valid findings and verification passed (`computeEvent` in `tools/pr-review/verdict.ts`), in one of two cases and no other:

- The merge state is `CLEAN` and no changed file is code-owned. That is a plain merge.
- The merge is `BLOCKED`, or a changed file is code-owned on a `CLEAN` one, and the code-owner review the operator cannot give is shown to be the only requirement that can be unmet. That is the administrator bypass, and only when `--allow-admin` was passed.

The tool checks ownership itself because GitHub's merge state does not show it. Pull requests 370 and 372 touched owned paths, and GitHub reported both `CLEAN` with only the App's approval, for a cause not yet known (#373). So `CLEAN` is not taken as evidence that the base branch's rules are met, and an owned path is held to the same checks on either state. The tool reads the first CODEOWNERS that exists in `.github/`, the repository root or `docs/`, the order GitHub uses. When none of the three exists nothing is owned. The files it judges are the ones the merge changes, not the pull request's own file list. That list is a diff from a merge base, which can leave out an owned file the merge changes: when the branches have several merge bases, or when the default branch renamed a file to an owned path while the pull request edited it under its old name. When ownership cannot be established (a failed read, GitHub not finding the base commit included, a missing test merge, one whose parents are not the base head and the reviewed head, a file list that is empty or has 300 entries, a rename listed without its old path, or a CODEOWNERS line outside the form below), a `CLEAN` merge refuses with or without `--allow-admin` and is left to the operator. So a repository whose CODEOWNERS uses a wildcard gets no merge from this tool.

Neither merge state shows that the code-owner review is the only thing missing. The bypass skips every rule in the default ruleset, and GitHub reports no list of the rules an open pull request leaves unmet. Its `reviewDecision` reads `REVIEW_REQUIRED` both for a missing code-owner review and for an approval it does not count, and its rule-suite records cover pushes, not an open pull request. So the bypass needs all of these, each read rather than inferred:

- At least one changed file owned under CODEOWNERS at the base commit, by its current path. A rename's old path does not count here, because it could only make the bypass easier to get. So a pull request whose only owned path is the old name of a rename gets no merge from this tool on either state. The tool reads CODEOWNERS (`tools/publish/codeowners.ts`) with GitHub's rules for the one form this repository uses: a pattern anchored with a leading `/`, made of literal path characters, with an optional trailing `/` for a directory, the last matching line winning and a line with no owners leaving its paths unowned. A wildcard, a negation, an escape, a character range, an unanchored pattern, or an owner that is not `@user`, `@org/team` or an email refuses the merge rather than matching nothing.
- The App's approval of the reviewed head as the latest submitted review, and no reviewer whose latest review, comments and pending reviews aside, requests changes. A review that approves, dismisses or requests changes with no author login (a deleted account) refuses, since reviews are grouped by author.
- Every active rule on the default branch, from GitHub's rules-for-a-branch endpoint and from its classic branch protection, shown met apart from the code-owner review, which a `pull_request` rule or the classic review settings must require. GitHub's "Branch not protected" 404 means no classic protection, and any other failure reading it refuses. `non_fast_forward` and `deletion` are push protections a merge cannot break. A `required_status_checks` rule is met when each check it names succeeded on the head and no check of that name did anything else. A check that names an app needs a run from that app, read from the head's check runs, and refuses when any run of that name has no readable app id. Requiring the branch to be up to date also refuses. Classic protection refuses when linear history, conversation resolution, a locked branch, signed commits or push restrictions are on. A `pull_request` rule is met when enough reviewers with push access (GraphQL's `authorCanPushToRepository`) approved the head as their latest opinion and merge commits are allowed, with last-push approval, thread resolution, named reviewers and the extra approval for unattributed changes all off. Any other rule type, parameter or shape refuses.

A missing CODEOWNERS, a file list that cannot be read whole, a check-run list shorter than GitHub's count, and any read that fails refuse the bypass as well. A refused bypass is left to the operator, who merges by hand with a bypass-rationale comment.

As read on 2026-11-13, this repository's default branch carries `code_quality`, `code_scanning` and `copilot_code_review` rules, and a `pull_request` rule with last-push approval and the extra approval for unattributed changes on. The tool checks none of those, so it refuses every bypass here until the rulesets or the checks change, and the operator merges owned-path pull requests by hand.

Both also require the review to have been posted and to carry its id, no finding at or above the severity floor, every check to have succeeded, and the head to be the one reviewed. A severity the tool does not know counts as at or above the floor.

A `COMMENT` never merges, whatever made it one, the changes CI cannot vouch for by design included. Those are most often an edit under `.github/` or `.claude/`, or to a project standards file or living document the reviewer's config lists, and "Limits" in `tools/pr-review/README.md` has the full list. `CONTRIBUTING.md` allows the administrator bypass on the App's `APPROVE` plus a passing `premerge`, and calls any other bypass an operator override. The tool refuses and says so, and the operator merges that pull request by hand with a bypass-rationale comment.

`--allow-admin` is only for a merge the operator ordered. The tool cannot check that, so its refusals say so and an agent reports them to the operator rather than adding the flag. It requires `--admin-reason-file`, and the reason is posted on the pull request just before the bypass merge on an `APPROVE`, once every check that can refuse has passed. A `CLEAN` merge that touches no owned path takes no bypass and posts nothing, even with the flag. `CONTRIBUTING.md` has every use of the bypass say why in the pull request, and automating the bypass without that would automate a breach of the process.

### A head the App already reviewed

The hub skips a head that has an App review, and `review-merge` merges only on a review its own run posted. So a pull request that a hub `pass` or a hand-run `pr` reviewed first gets no merge from `review-merge` on that head, even when that review is an `APPROVE`. It refuses with the code `already-reviewed`. The way out is a new commit, or the operator merges it by hand under the rules in CONTRIBUTING.md. This is a known cost, and whether `review-merge` should accept an earlier App review is an open question for the operator (`docs/decision-log.md`, "review-merge runs the review through the hub").

### Run it from a dedicated clone

`review-merge` runs only from a clone of agent-harness-core that is clean, untracked files included, also one that only a local ignore rule hides from `git status`, and at `--tool-head`, a full 40-character commit id that must be agent-harness-core's default branch head. The reviewer checkout meets the same bar at the same pin, because the hub gets the App's key and `premerge` the owner's token. There is no default pin, and a missing or malformed one is a usage error. Keep a dedicated clone for it (`~/.claude-publish/tool` in the operator's setup, which doubles as the reviewer checkout), bring it to the default branch head before each run, and pass the commit it now holds:

```
git -C <clone> fetch origin <default branch>
git -C <clone> checkout --detach origin/<default branch>
git -C <clone> rev-parse HEAD
```

The hub holds that checkout to `harness.pin` in the hub config as well. So each time the checkout moves, the operator sets `harness.pin` to the same commit before the next run. Until then the hub refuses, before it asks GitHub for anything, and says the checkout is not at the commit `harness.pin` names.

### Run it in the background

`review-merge` is a long run. It waits up to `--checks-timeout-min` (30 by default) for checks, then up to 50 minutes for the reviewer, well past a tool shell's foreground limit (10 minutes in Claude Code's Bash tool). Run it in the background with stdout and stderr redirected to a log file and an exit line appended after it:

```
<command> > <log> 2>&1; echo "exit=$?" >> <log>
```

Then poll the log with a bounded wait until the exit line appears. Do not wait on the background task's completion notice instead. It reports on the shell that started the run, not on the work, and a dispatched agent is not woken by it.

## Limits

- Forks are refused.
- Closing keywords inside code spans and fences count.
- A merge that changes 300 files or more is refused, with or without `--allow-admin`. GitHub's compare endpoint lists at most 300 files and gives no total, so a list that long may be cut off.
- When the default branch moves and GitHub has not rebuilt its test merge yet, the tool refuses. Run it again, unless the message says the App's review was already written. Then the head needs a new commit first (exit code 4, above).
- A short time, the length of a few `gh` calls, passes between the last reads and the merge. A review, rule, check, title, body or CODEOWNERS change in that time is not seen. `--match-head-commit` pins the head only, so a new commit on the default branch in that time is not seen either.
- A pull request with more commits than GitHub's commits endpoint returns (250) is refused, since an unread commit message could still close an issue.
- Only a `SUCCESS` conclusion counts as a passing check. `SKIPPED` and `NEUTRAL` block.
- A body line opening with "Generated with", after any punctuation or emoji, is refused. A legitimate line that opens that way is refused too. Mid-sentence prose passes.

## The permission rule

`install/Install-Harness.ps1` merges a deny of raw `gh pr create`, `gh issue create`, `gh pr merge` and `gh alias set` in the Bash and PowerShell tools, plus the forms with a flag between the group and the subcommand (`gh pr --repo x merge 5`), into each installed project's `.claude/settings.json`, from `core/claude/templates/settings.permissions.json`, so an agent reaches for this tool instead. The rule is project-scoped: nothing puts it in the account's own settings, so a repository without the harness keeps raw gh. The installer adds the rules to whatever the project already denies and refuses, before it writes anything, when that fragment is unreadable or empty or the project's permissions block is not shaped to take them. It also installs the `publish` skill, which points agents at this tool, under `.claude/skills/publish/`.

A project can opt out of the canonical merge rule only, so its coordinator can run `gh pr merge <n> --admin --match-head-commit <sha>` (operator ruling 2026-11-14). The coordinator does so only when the App's latest review on that head is APPROVE, a `tools/pr-review/cli.ts premerge --pr <n> --repo <owner/name> --closes <n[,n...]|none> --terms <absolute path> --expect-head <sha>` run passes on it, and the bypass-rationale comment is posted before the merge, the conditions CONTRIBUTING.md sets. The opt-in is a key in the project's committed `.claude/.harness-manifest.json`, with a sentence saying what the project accepts:

```json
"allowRawPrMerge": { "risk": "<what an agent shell that can run raw gh pr merge here could do>" }
```

The next install then leaves out `Bash(gh pr merge *)` and `PowerShell(gh pr merge *)`, removes them from the project's deny list whoever added them, and prints the risk sentence. Nothing else changes: the flag-first merge rules (`gh pr * merge *`), the create rules and `gh alias set` stay denied, so `gh pr --repo x merge 5` is still refused there. Deleting the key restores both rules on the next install. Claude Code's deny rules match by prefix and one cannot carve an exception out of a broader one, so the opt-in drops the two rules whole: an opted-in agent shell can run any `gh pr merge` form that starts with the subcommand, not only the `--admin --match-head-commit` one. Without the key every install denies them. A key that is not an object with a non-empty string `risk`, or one recorded when the fragment no longer holds both rules, refuses the install before it writes. The opt-in does not change `review-merge`, whose own merge rule and `--allow-admin` checks are as above.

The deny list is a tripwire against the common direct forms, not a boundary. Claude Code's permission docs (code.claude.com/docs/en/permissions) say a Bash rule matches the command text after compound commands are split and a fixed set of wrappers is stripped, and that a deny rule "isn't a security boundary around the program". Known bypasses remain:

- `gh api` writes. The list does not deny `gh api`, because agents use it for reads.
- The edit and comment subcommands: `gh pr edit`, `gh pr comment`, `gh pr review`, `gh issue edit` and `gh issue comment`.
- Shell wrappers such as `bash -c`, `pwsh -c` and `env`, which the rules cannot see inside.

The gates that enforce the route are this tool's own refusals and the repository's merge rules, the App review and the CI ruleset. Text published by a route that skips the tool meets none of the tool's refusals.
