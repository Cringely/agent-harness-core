# Agent Harness Core

This is a process layer and pattern documentation, extracted from the SpaceMolt harness. It defines process-role agent definitions, session hooks, and design patterns for running AI coding agents on a project. This repo contains no code library, only the docs and ceremony layer that explain how and why the agent coordination works.

## Layering model

Three layers make up a working setup. This repo is the core layer: the shared agent definitions, hooks, and templates that apply to any project. `~/.claude` is the user's global layer, already carrying personal skills and rules that apply across every repo the user touches. A project's own `.claude/` directory is the installed copy of core plus whatever that project adds on its own. The account layer is the kernel, and layer rules ship from core into each project.

The rule that keeps these from drifting into a mess: core is upstream. Projects never edit an installed file in place. If a project needs something different, it adds a project-local file alongside the installed one rather than changing it, and if the change turns out to be broadly useful, it goes back to core through the flow in CONTRIBUTING.md. Editing installed files directly is how forks rot: the next install silently overwrites the edit, or the project drifts far enough that re-installing breaks it.

## What's here

| Path | Contents |
|---|---|
| `core/claude/agents/` | Self-contained process roles `adversarial-reviewer`, `doc-steward`, `research-scout`, `soc-monitor`, `task-reviewer`. See `patterns/agent-def-shape.md` on why none point at a charter yet |
| `core/claude/hooks/` | Worktree gate, write-scope gate, model-tier gate, Bash tripwire (opt-in), session guardrails, drift check, wave-close handoff, prose-lint-on-write. `core/claude/templates/settings.hooks.json` is the list of Claude Code hooks that actually gets wired. This row goes stale, that file does not. The three git hooks in the same directory, `pre-commit`, `pre-push` and `commit-msg`, are wired a second way, through `core.hooksPath` (see Install) |
| `core/claude/templates/` | `guardrails.template.md`, two settings fragments (`settings.hooks.json` for the hooks, `settings.permissions.json` for the project-scoped deny of raw gh publishing), a scratch `.gitignore` and `manifest-local.gitignore`, installed as `.claude/.gitignore` to keep the per-machine sidecar out of a commit, and `project-settings.template.md`, rendered into `.claude/rules/harness/project-settings.md`, all of which the installer applies on every run, a ceremony ledger template it applies only under `-IncludeCeremonies`, plus three reference templates it leaves in core: agent-def authoring, the reviewer-lockout protocol, and the untrusted-content boundary block |
| `core/claude/skills/` | Skills the installer copies into a project's `.claude/skills/`. Today that is `publish`, which points every issue, pull request and merge at `tools/publish/` |
| `core/claude/rules/` | Layer rule files and layers.json, which assigns each file to the code, documents or physical layer and defines the project settings. The installer copies the layers a project records into its .claude/rules/harness/ |
| `core/claude/agent-frontmatter-keys.json` | Every frontmatter key Claude Code accepts in an agent definition, plus core's own `writeScope`, with the docs page it was checked against. `-Audit` and `test/agent-frontmatter-keys.test.ts` both read it. It is never copied into a project |
| `core/claude/deps.json` | The dependencies the kernel and each layer rely on, tools and Claude Code plugins, each with its severity per layer, a probe, and a pinned install where one exists (git on Linux is installed unpinned). Both installers read it on every run (see Install) |
| `patterns/` | The design docs behind the above, listed in [`patterns/INDEX.md`](patterns/INDEX.md) |
| `install/` | The installer that copies core into a project's `.claude/`. The `Export-Account.ps1` and `Install-Account.ps1` pair that carries the account layer between machines (see below), with `AccountShared.ps1`, the library both dot-source for the payload tables they have to agree on. `Deps.ps1`, the dependency preflight both installers dot-source. `Restore-ClaudeProject.ps1` for moving a project, its session history and the `~/.claude` global layer to another machine. `Start-CappedCopilot.ps1`, which launches Copilot CLI with a per-session credit cap. `check-account-payload.sh`, the commit-time check that staged `account/claude/` paths match a fresh export. And the Pester suites beside them |
| `tools/pr-review/` | This repository's own pull request reviewer, run by hand: a tool-less model reviews the diff, code computes the verdict, and a GitHub App posts it (#120). The process that holds the App key (`hub.ts`) is not the one that reads the pull request's text (#146). Outside the paths `.github/CODEOWNERS` assigns, its approval is what normally supplies the one approving review `master` requires before a merge. It never approves a change under `.github/` or `.claude/`, or to this file or `CONTRIBUTING.md`, among others its README lists, so the operator merges those by hand. On an owned path the operator merges through the recorded administrator bypass alongside the App approval (see Testing and merging). Not part of core, and nothing installs it. [`tools/pr-review/README.md`](tools/pr-review/README.md) covers setup and commands |
| `tools/publish/` | The publish route for issues, pull requests and review-then-merge (#274): every create, edit and merge goes through one tool whose gates fail closed, and `review-merge` runs the `tools/pr-review/` App reviewer through its hub and merges only on what its merge rule allows. Not part of core, and nothing installs it. [`tools/publish/README.md`](tools/publish/README.md) covers setup, commands and gates |
| `account/claude/` | The workstation account layer: rules, agents, skills, the Vale prose-lint kit, hooks, templated `settings.account.json` and `mcp-servers.json`, and ccstatusline's own config at `ccstatusline/settings.json`. Generated by `install/Export-Account.ps1`, never hand-edited |
| `packs.json`, `packs/` | The source of the installable plugin packs and the packs generated from it, with `.claude-plugin/marketplace.json` beside them. Generated by `tools/packs/cli.ts`, never hand-edited (see Packs) |
| `tools/packs/` | The pack generator and its `--check` drift gate (#254). Not part of core, and nothing installs it |
| `tools/model-currency/` | The kernel's model currency check: every exact model ID, and every tier alias written as a `model` setting or a `--model` option, under the roots given, against the latest models, with aliases resolved live. `--aliases` is a separate mode that reads no files and reports which model each tier alias resolves to on this machine, against the latest (#258). Anything in scope it did not read (an unreadable, oversize or binary file, or a symlink) makes the run inconclusive instead of clean. Excluded classes (`.jsonl` files, backup names, and a default list of directories such as `worktrees` and `.superpowers`) are counted in the last line as excluded. Run by hand. Nothing installs it |
| `test/` | The `bun test` suite, covering the hooks, the agent definitions (frontmatter keys, names, and the doc-steward tool grant), `tools/pr-review/`, `tools/publish/`, `tools/packs/` and `tools/model-currency/`, plus the publish skill's checkout-allowlist helper (`publish-resolve-core.test.ts`, for `core/claude/skills/publish/resolve-core.ts`) and its deny fragment (`publish-permission-rule.test.ts`, for `core/claude/templates/settings.permissions.json` and the skill text), the CI secret-scan job's workflow steps (`secret-scan-ci.test.ts`), what a workflow file may hold and be started by (`workflow-secrets.test.ts`), the code owner lines and the test folder that the required checks rest on (`required-checks.test.ts`), the commit-time account payload check (`account-payload-check.test.ts`, the one `install/` script tested here rather than in Pester), and the layer rules: `layer-rules.test.ts` checks the shape of `core/claude/rules/layers.json` and that no file points at a moved rule by its account path. `test/regression/` is the regression net (#96): `manifest.json` maps selected past defects to existing bun tests recorded as pinning their fixes, most of them marked `assumed` rather than ablated, and `bun run regression` runs them and prints each defect as caught or not caught (see `test/regression/README.md`). It measures only known failure classes, so a green run is not evidence the harness is sound |
| `docs/` | Design specs and plans under `docs/superpowers/`, the security control register (`docs/security-controls.md`, pinned by `test/security-controls.test.ts`), the decision log (`docs/decision-log.md`), and two HTML writeups at the top level: a memory-systems assessment and a two-day recap from 2026-08-02 |
| `.github/workflows/` | `test.yml`, the one workflow. This repository's entry in the operator's hub config, shown in `tools/pr-review/hub-config.example.json`, names which of its jobs the pull request reviewer reads to decide what CI vouches for (see Testing and merging). `.gitleaks.toml` at the repo root configures its secret-scan job |

## What's deliberately absent

The TypeScript code that originally sat alongside this process layer, a store, a planner seam, a dashboard, a way to score agent runs, stays in `spacemolt` for now. None of it is reusable as-is. The pattern docs here describe the design so a second project can build it in whatever language fits, rather than importing code that assumes one specific stack. If a second TypeScript project ever needs the same code, that's the point to reconsider vendoring it here.

Skills already global in `~/.claude` (prose review, prose linting, council review, session handoff, and the memory system) are assumed to already be on the machine and are not duplicated here.

## Install

Prerequisites: PowerShell 7 (`pwsh`). Every other tool a layer relies on is declared in
`core/claude/deps.json`, with a probe, a minimum version and one install command per platform:
winget on Windows, apt or npm on Linux, each at an exact version (git on Linux is the one named
exception, below). The installer probes them before
its first write, and a missing hard dependency refuses the install and prints its install command.
The hard ones are `bun`, since every TypeScript gate runs on it and fails open without it under
Claude Code (each is registered as a bare `bun` command, except the Bash tripwire, which `sh -c`
starts with `exec bun`), and Git Bash on Windows, which Claude Code runs the three shell hooks through. Git
Bash is found under the Git for Windows install, never from PATH, where a bare `bash` can be the WSL
launcher. The code layer adds `git` as a hard dependency. On Linux its install is `sudo apt-get
install -y git` with no version pin, a deliberate exception to the exact-version rule (operator
ruling 2026-11-12, #310). Ubuntu's archive keeps only the current patched build, so an exact pin
either fails once that build is superseded or forces an unpatched one. The manifest marks this with
an `unpinned` reason in place of `version`, which the validator accepts only on an apt install. A
missing optional one, such as `vale` for
the prose-lint hook, `gh` or the `claude` CLI, gets a warning with its command and the install
carries on. Nothing is installed unless you pass `-InstallDeps`, which runs each missing
dependency's install command and probes it again. `-WhatIf` runs the probes, prints each command
`-InstallDeps` would run, and stops before writing anything.

Claude Code plugins are declared in the same file. This installer handles the project-scope ones a
layer uses, such as `code-review` and `feature-dev` for the code layer, and leaves user-scope
plugins to the account installer. A plugin from Anthropic's two marketplaces is trusted without a
commit pin, but only while that marketplace is registered from Anthropic's own repository. A
marketplace registered under one of those names from anywhere else is refused, and nothing from it
is installed or recorded. The installer records a content hash of its install directory in the sidecar and warns
when that hash changes, and `-InstallDeps` records it again once you have looked at the change. A
record with no usable hash vouches for nothing, and `-Audit` reports it as `plugin-unverified`. For
an installed, enabled plugin the next run warns and records the current copy afresh, with two
exceptions. A pinned third-party plugin is checked against its pin rather than its record, so the
run leaves that record alone. A first-party plugin that follows its marketplace sha loses the
recorded sha along with the record, so when the marketplace sha differs from the manifest pin the
run warns about that move instead, and `-InstallDeps` updates the plugin and records the new copy.
A record with a hash but no install path is also `plugin-unverified` in `-Audit`, yet it still
detects a change. A plain run records the install path when the installed copy matches the hash. A
changed copy warns `changed since recorded` and waits for `-InstallDeps`, like any changed plugin. A
third-party plugin needs either a pin, checked before it is installed and again after, or an
`allowUnpinnedPlugins` entry in the project manifest whose `risk` sentence says what the project is
accepting. The prose-lint hook also wants the
prose-lint styles kit on the machine. Missing it degrades to an advisory skip, never a blocked
write. `session-start-drift-check.sh` also wants `sed`, `tr` and `awk`
(Git Bash ships all three) plus a reachable core checkout. Missing any of them makes it print
nothing, which is also what it does when the project has no drift.

The Claude Code hooks act only under Claude Code. GitHub Copilot CLI also reads hooks from
`.claude/settings.json` and treats a failing `preToolUse` hook as a deny, so every hook here exits 0
with no output when `COPILOT_CLI` is set and `CLAUDECODE` is not. That stand-down happens inside
each script, so it holds once Copilot reaches the script. Copilot's shell tool fires the `Bash`
matcher (verified live), so `wave-close-handoff.sh` runs after every Copilot shell call and stands
down there. A dispatch also went through with the `bun` gates installed when Copilot was launched
from a subdirectory of the project (verified live). Under Copilot, enforcement comes from written
policy and the git hooks below, which run on every commit and push whatever made them. A third
harness that sets neither variable gets the hooks acting as they do under Claude Code.
Four hook commands run through `sh -c` so a PowerShell host passes `$CLAUDE_PROJECT_DIR` to the
script unexpanded: the three `sh` hooks and, where `-IncludeBashTripwire` installed it, the Bash
tripwire, which `sh -c` hands to `bun`. They need `sh` on the PATH of the Copilot process, so
launch Copilot from Git Bash or put Git's `usr\bin` on PATH first. Without `sh` the three `sh`
hooks each log an error and block nothing. The tripwire fails the other way: it is a `preToolUse`
hook, so without `sh` every Copilot shell call in a project that installed it is denied. The
`sh -c` form works on PowerShell 7.3 and later. Windows PowerShell 5.1 and PowerShell 6.x through
7.2 use legacy native argument passing, which strips the inner double quotes, so a project path
containing a space splits into two arguments and the hook misses its script. The `sh` hooks then
do nothing, and the tripwire again denies every Copilot shell call. For a project not yet
re-installed, or a Copilot session in either situation with the tripwire installed, Copilot's
documented stopgap is
`{ "disableAllHooks": true }` in the repository's `.github/copilot/settings.local.json`, which also
turns off that repository's own Copilot hooks.

To keep a Copilot session from running uncapped, launch it through
`pwsh -NoProfile -File install/Start-CappedCopilot.ps1 [-MaxAiCredits <n>] <copilot arguments>`. It
passes `--max-ai-credits` (500 unless `-MaxAiCredits` says otherwise, never below the CLI's minimum
of 30) and writes the CLI's `--usage-output-file` JSON under the per-user local application data
folder, outside any repository. Every other argument reaches `copilot` as PowerShell binds it. From
bash, `--model:gpt` arrives split in two and a bare `--%` is dropped. The cap is a launch default
and not enforcement, since Copilot's in-session `/limits set max-ai-credits` command can raise it.
It is also soft and covers one process. Whether subagents and `/fleet` workers count toward it is not settled, and
the script's help records what is and is not known.

Recommended, not required: the `code-context` MCP server (`@infino-ai/code-context`) gives agents
ranked hybrid search over a repo instead of grep-crawling it, and its `sql` tool answers counting
and ranking questions that file tools cannot express. It indexes locally, with local embeddings.
This installer does not install it. Add it as a Claude Code plugin with
`/plugin marketplace add infino-ai/code-context` then `/plugin install code-context@infino-ai`.
Nothing here requires it. No hook calls it, `research-scout` reaches for it only when it is
present, and the installer records whether it found one under `stackDetected` in the per-machine
sidecar (`.claude/.harness-manifest.local.json`), not the manifest a project commits.
Its absence costs search quality, nothing more.

```
pwsh install/Install-Harness.ps1 -Target <project-root>
```

`-IncludeCeremonies` also installs the ceremony components (the `soc-monitor` agent, the
`wave-close-handoff` hook, and the ceremony ledger), opt-in because they assume a project already
runs standup/wave ceremonies. `-Force` overwrites files the project has modified since install. The
default is to skip a modified file and warn.

`-IncludeBashTripwire` installs the Bash tripwire, a PreToolUse hook on Bash that is off unless you
ask for it. It asks, or denies the clearest cases, and never allows, so it can only add friction.
That an ask from it still stops a command in `bypassPermissions` mode was observed only in a
headless probe. It matches four kinds of command: a
recursive delete of `/`, `~`, a home directory or a drive root (denied) or a recursive force delete
of a `.git` directory or a bare variable (asked), `git push` with `--force`, `-f`, `--force-with-lease` or a `+refspec`, a
`curl` or `wget` download piped into a shell, and a read of credential material (`gh auth token`,
`op read`, an ssh private key, a `.env` file or anything under `secrets/`). It runs locally with
bun, needs no API key, and sends nothing off the machine. It reads command text with a small
tokenizer and does not expand variables or follow aliases, so it catches the accident and the
habitual shortcut, not a command written to evade it. Besides its structured reads, it always reads
the whole input as flat text, ignoring quotes, comments and heredoc boundaries, so any listed
pattern anywhere in the input prompts at least. The cost is a prompt on a command that only
mentions a pattern, such as `echo "git push --force"` or a commit message that names one, and on a
recursive delete split across lines with a trailing backslash, which the flat read takes for `/`.
The flat read only ever asks. A deny comes from the structured reads, which read heredoc bodies as commands
whatever command they feed, so a commit message or note written through a heredoc is denied when
one of its lines is a root delete. A hosted-classifier
design was rejected
because command text can carry inline secrets and the vendor's retention terms set no limit.
Without the switch, neither the script nor its settings entry is installed. Re-running without it
leaves an installed copy in place.

`-Layers` names the project layers: `code`, `documents`, `physical`, or `none` for no project
layers. It takes a list (`-Layers code,documents`) or one comma-separated string. The kernel is
always on and is never listed, and `none` cannot be combined with a layer. The choice is recorded
in the manifest, so a later run without `-Layers` keeps it. A fresh install, and a manifest written
before layers existed, record `code`. Each layer's rule files, listed in
`core/claude/rules/layers.json`, install into `.claude/rules/harness/` and are tracked like any
other managed file. A hand-written file already at one of those paths is kept and reported, the
same as anywhere else in the layer.

Three settings are recorded beside the layers. `-StatusCadence` is `silent` or `heartbeat`,
`-Audience` is `peer-engineer` or `plain-all-roles`, and `-LengthBudget` sets a default word
budget, with `0` clearing it. A flag sets its value, the recorded value stays when the flag is
omitted, and a project with nothing recorded gets a default from its layers: `heartbeat` when they
include `documents` or `physical`, `plain-all-roles` when they include `documents` without `code`,
and no length budget. Changing `-Layers` alone never changes a recorded setting. The four flags
apply to an install run only, and the installer refuses them beside `-Audit`, `-Accept`,
`-Unaccept` or `-Prune`.

Every install writes `.claude/rules/harness/project-settings.md` from the recorded layers and
settings, using `core/claude/templates/project-settings.template.md`. It is not tracked in the
manifest's `files` map. Instead its first line is a marker holding a hash of the rest, and an
install regenerates the file only when it is absent or still matches that marker. A hand edit, or
a file at that path the installer never wrote, is kept with a warning, as with any other modified
managed file, and `-Force` replaces it. Change a setting by re-running the installer with its flag.

Dropping a layer never deletes its rule files. A file still on disk is left in place with a
warning, since it may carry project edits. Delete it by hand if the layer is gone for good, and the
next install drops its record from the manifest.

`pre-commit`, `pre-push` and `commit-msg` are git hooks rather than Claude Code hooks. The
installer copies them into `.claude/hooks/` with the rest and then, when the target
is a git repository, sets `core.hooksPath` to that directory, so git runs them on every commit and
push whoever or whatever made it, including an edit that never went through Claude Code. That setting
replaces the repository's whole hooks directory, so the step is skipped, with the `git config` command
to run by hand, when `core.hooksPath` is already set, when `.git/hooks/` already holds a real hook, or
when git does not answer for the target's own repository. Where the dependency preflight lets a run
without git through (git is optional outside the `code` layer), the run still finishes with exit 0,
and a target inside a repository gets a warning with that command and a `FAILED` row for
`git:core.hooksPath`. The Claude Code hooks take the other path:
`core/claude/templates/settings.hooks.json` is merged into the project's `.claude/settings.json`.
So is `core/claude/templates/settings.permissions.json`, whose deny rules for raw `gh pr create`,
`gh issue create`, `gh pr merge`, `gh alias set` and related forms are added to the project's own (#274). A project whose committed manifest records `allowRawPrMerge` with a risk sentence keeps every rule except the two canonical `gh pr merge` ones, which lets its coordinator merge with `gh pr merge --admin --match-head-commit` once the App's latest review on that head is APPROVE, a `premerge` run with `--expect-head` passes on it, and the bypass-rationale comment is posted, as CONTRIBUTING.md requires (see `tools/publish/README.md`). They stay in the project:
the account installer ships no such rule. A fragment that cannot be read or lists no rule, or a
project `permissions` block the rules cannot be added to, stops the install before it writes.

### The identity gate is off until you configure it

The installer wires a `pre-commit` and a `pre-push` hook that refuse to let an identifying string
reach a remote: a legal name, a personal email address, the workstation username, the machine
hostname. Until you tell them what to look for, they print a notice on every commit saying identity
checks are skipped, and check nothing.

To turn them on, create `~/.claude-account-identity.json`:

```json
{ "names": ["Your Name"], "emails": ["you@personal.example"] }
```

The username and hostname arms are derived from the environment and need no configuration. That file
is read from your home directory and never committed anywhere, which is the point: a gate searching
for your name cannot carry your name in the repository it protects.

Once the file exists, a file that cannot be read is a hard refusal rather than a skip. Something was
declared and the gate cannot see it, which is a different situation from never having declared
anything. The same refusal covers a file that is not well-formed UTF-8, including UTF-16 and
Latin-1 or Windows-1252 saves, because an accented letter in those encodings would never match the
UTF-8 form git stores.

A file that declares emails but has no `names` key is a refusal too, in the git hooks and in the PR review tool,
because the name is the channel that leaked before and a dropped key would otherwise read as having no names to
protect. Write `"names": []` to opt out of the name channel on purpose. The account exporter's own scan still
accepts an emails-only file.

The same two hooks also run a personal-term channel, which is opt-in per clone. Set the local git
config `harness.personalTermsFile` to a JSON list of the form `{"terms": [...]}` and a commit or push
carrying any listed string is refused. Where that config is unset the channel is skipped silently,
and where it is set, a list that is missing, empty or malformed is a hard refusal. The same list is
read by `install/Export-Account.ps1`, described below, and by `premerge` in `tools/pr-review`. The
pull request reviewer checks its reviews of public repositories against a list of its own, a secret the
operator holds ([`tools/pr-review/README.md`](tools/pr-review/README.md), "The public-repository scan").

`pre-commit` can also chain one check of a clone's own. Set the local git config
`harness.preCommitChain` to the file name of a POSIX sh script in the hook directory, beside the
installed `pre-commit`, and the hook runs it with `sh` after the identity gate and secret scan pass.
A non-zero exit refuses the commit. The script is never taken from the work tree, and a value
holding a slash or a backslash refuses: a path into a checkout would run whatever the checked-out
branch carries, in the committer's shell, on every commit. A chained script is trusted exactly as
far as the hook beside it. Where `.claude/` is gitignored, as it is here, the hook directory is
installer output that every worktree reads through `core.hooksPath`. A branch that tracks files
under `.claude/hooks/` replaces them on checkout, switch, merge or pull, and re-running the
installer restores them. Only the
clone's local config counts, never a global value. A key set but empty refuses, and so does a
script missing from the hook directory, so a clone that opted in never commits with its gate off.
This is how a project adds a gate without editing its installed `pre-commit`, which the audit would
report as project-modified. Pinning the edit as an accepted overlay would stop the installer from
updating the gates above it.

The `.harness-manifest.json` behind that is a record of two different things, not one. `files` maps
each installed path to the SHA256 it had at install time, which is what makes a project edit
detectable. `accepted` maps a path to the hash of the project's own fork, pinned deliberately, and
says the divergence is the intended state. `coreCommit` is the third field, recording which core
commit the layer was installed from. A manifest written before this shape existed, a flat
path-to-hash map, is migrated on the next run with every hash preserved under `files`. Hashes
are taken over text with CRLF folded to LF, so a checkout with `core.autocrlf` and a project that
commits the same content as LF read as the same file. A file holding a NUL byte is hashed as it is.
A hash recorded as raw bytes by an earlier install still matches, and a re-install replaces it
with the normalised form for each file it installs or finds identical to core, including a raw hash of
CRLF bytes recorded for what is now an LF copy. A line-ending difference alone is not a modification,
and the one case it still rewrites is a copy that gained CRs where core's file has none, such as an
LF shell hook converted to CRLF. The
current shape adds `schemaVersion` (3), `layers` and `settings`, described with the install flags
above, without dropping any of those fields. Every write sorts each map's keys, so a re-install that
changes nothing leaves the committed file byte-identical. Lists keep their order. A `layers` or
`settings` value outside what `core/claude/rules/layers.json` defines stops every installer command
before it writes anything.

None of that travels between clones, which is exactly why two other fields never reach this file:
`coreRepo` (an absolute path to the core checkout) and `stackDetected` (the per-machine plugin,
output-style, and MCP-server inventory, plus the timestamp of the scan that found it). Both live in
a second file instead, `.claude/.harness-manifest.local.json`. The installer keeps that file out of
a commit by checking, with `git check-ignore`, that the target's own `.claude/.gitignore` actually
covers it before every write, rather than assuming that installing its `.gitignore` template
already took care of it. A target whose `.claude/.gitignore` predates this file, or forked it
without the ignore line, gets a warning instead of a silently unprotected sidecar. Any stale copy
already on disk is removed too, but only once git confirms it is not tracked. A copy already
staged or committed is left exactly where it is, with a warning naming `git rm --cached`. Git's
answer counts only when it comes from the target's own repository, so `GIT_DIR`, `GIT_WORK_TREE`,
`GIT_INDEX_FILE` or `GIT_COMMON_DIR` naming another one (git exports `GIT_DIR` inside every hook)
is treated the same as dubious ownership or a missing git: git cannot answer. What happens then
depends on whether a sidecar is on disk. If one is, the installer refuses rather than guess, and it
decides that before writing anything, so a refused install, `-Accept`, `-Unaccept` or `-Prune`
exits non-zero with every managed file, `settings.json`, the manifest and the sidecar unchanged.
If none is, it warns that the tracked state is unknown and carries on without writing one. An index
entry for a sidecar that is no longer on disk gets the `git rm --cached` warning as well, and the
run continues. `session-start-drift-check.sh` reads `coreRepo` from the sidecar
to find core without an environment variable, and runs that checkout's installer only if the
checkout is also listed in `~/.claude/harness-core-checkouts` (one absolute path per line, in the
user profile, outside every repo). A sidecar can be written by a project, so the path it names is
not trusted on its own. A full install appends the checkout it runs from, and a project installed
before this check needs one re-run of the installer. Until then the hook prints one
"not on the checkout allowlist" line at session start. The publish skill holds `coreRepo` to the same
list: its helper, `.claude/skills/publish/resolve-core.ts`, prints the path of `tools/publish/cli.ts`
only for a listed checkout outside the project, and the skill stops otherwise. It compares real paths, so a
link or junction cannot alias a checkout onto the list or a project directory out of the project.
`HARNESS_CORE_ALLOWLIST` points the hook and the installer at a different file. The publish helper ignores
it, because a project can set that variable in the session that runs the helper, and reads
`~/.claude/harness-core-checkouts` under `USERPROFILE`, or `HOME` when that is unset. Those two do move
the list, and a session able to set them can already register hooks. When the sidecar is missing but the committed
manifest exists (an install ran, but the write was refused), the hook prints one line saying so
instead of going quiet, and points at a plain installer run, which says why the write was refused.
`-Audit` reports it too, except on the legacy shape below, where it compares against the values
still embedded in the manifest. A project that installed an earlier version of this layer
has both fields embedded directly in `.harness-manifest.json`, and the next run of any installer
command splits them into the sidecar and drops them from the committed file, as long as that run's
ignore check passes. When it does not, the legacy values are dropped rather than migrated, same as
a fresh scan's would be, until the ignore rule is fixed and the installer runs again.

`-Accept <relpath>` writes the second kind of entry. Point it at a path relative to the project's
`.claude` and it pins that file's current hash, which turns a permanent audit warning into a silent
`overlay (accepted)` row. The pin is the hash of the fork's exact bytes, with one exception: a fork of
a file core itself ships with CRLF endings (a Windows checkout) is pinned over LF-folded text, so
line endings alone never move it. For every other overlay a line-ending change is a change, and
it reads `overlay (changed)`. That covers a fork of a file core ships with LF endings that gains
CRs after it was pinned, the same conversion `core-updated` reports on an installed file, and any
overlay of a file core does not ship, such as a project-only hook, where there is no core file to
compare with and any byte difference from the pin counts. It touches the manifest and the shared sidecar step described above, and
nothing else. Run it again after reviewing a
change to the fork to re-pin at the new hash. A path resolving outside `.claude` is refused rather
than pinned, and so is one already tracked in `files`, which is an installed file rather than an
overlay.

`-Unaccept <relpath>` drops a pin again, and takes the manifest key as readily as a path that
resolves to one, so a pin written by an older installer or carried in from another machine is still
droppable. It does not require the file to still be there, which is the point: a deleted overlay is
one of the reasons a pin outlives its usefulness. It refuses a key that is not pinned, and it never
touches the file itself.

`-Prune <relpath>` retires a manifest key for a file core no longer ships. It refuses a key core
still ships (that is not an orphan), a key pinned in `accepted` (drop the pin with `-Unaccept`
first, since a pin means the project owns the file), and `ceremony-ledger.json` (live state core
never shipped a source for). Otherwise it drops the manifest record and nothing else about the
pruned file: that file, if one is still there, is left exactly where it is, now untracked, which
is what then lets `-Accept` pin it as an overlay. The pruned-file logic carries no delete
primitive at all. Two earlier designs deleted a file, and adversarial review executed a real
deletion against both: an automatic loop that pruned every orphaned key on every install, where an
untrusted manifest key like `../../victim.txt` carrying that file's real hash drove `Remove-Item`
with no containment check. The other was a standalone `-Prune` that resolved its argument through a
containment check before deleting, where the check turned out to be textual and never resolved a
reparse point, so a directory symlink placed inside `.claude` walked `Remove-Item` straight past
it. A manifest key is untrusted, PR-modifiable input, and this command no longer trusts it with
anything sharper than a hashtable key removal. (Every `-Prune` call still persists a legacy
carry-forward through the same sidecar write a plain install makes. That write can remove
`.harness-manifest.local.json` itself when it is stale and confirmed untracked, and when a sidecar
is on disk and git cannot confirm either way it refuses before the manifest is written, so a retry
still has its record to drop (see the sidecar paragraph above). It is a separate mechanism from the
pruned-file logic and never touches the pruned file.)

`-Audit` writes nothing and reports drift in both directions, using a three-way compare of core
source, the manifest hash, and the installed file: `project-modified` and `untracked (differs from
core)` files are candidates to promote upstream, `core-updated` and `not-installed` mean the project
should re-run the installer (`core-updated` also covers an LF file that the project copy has converted
to CRLF, which the install rewrites), and `overlay (changed)` means a pinned fork has moved since it was
pinned (or an LF fork of an LF core file, or any overlay of a file core does not ship, has been
converted to CRLF) and wants re-reviewing. `missing` splits: a tracked file that was deleted comes back with a
re-run, while a deleted overlay exists only in the project's own history, so it is restored from
there or the pin goes with `-Unaccept`. Nothing automatic ever recreates the second kind. `orphaned`
splits three ways instead: a key core no longer ships whose file already left the project reads
`orphaned (already removed)`, one where the on-disk copy still matches the hash recorded at install
reads `orphaned (unmodified)`, and one the project edited since reads `orphaned (modified)`. All
three are `-Prune`'s job, the last of them followed by `-Accept` to pin the fork.

`not-installed (opt-in)` is the Bash tripwire on a project that never passed `-IncludeBashTripwire`.
Like `not-installed (ceremony-gated)`, it is listed but not counted.

Layers add six statuses. `not-installed (layer not selected)` is a rule file for a layer the
project does not record, and like `not-installed (ceremony-gated)` it is listed but not counted.
`installed (layer not selected)` is one still on disk after its layer was dropped. Delete it by
hand, and the next install drops its record. `settings-missing` and `settings-stale` mean
`project-settings.md` is absent, or is as the installer wrote it but differs, line endings aside,
from what the manifest now renders, and a re-run rewrites it. `settings-modified` means it was
edited by hand or never written by the installer, so installs keep it. Move the change into the
manifest with the setting's flag, then delete the file and re-run. `manifest-invalid` means the manifest's `layers` or `settings` value is one
the installer refuses. Fix the value the error names. Under `-Audit -Quiet` that is the only row
printed.

`plugin-changed` means a project-scope plugin's install directory no longer hashes to what the
sidecar recorded. `-Audit` hashes the recorded directory itself and never calls the Claude Code CLI.
Review the change, then re-run the installer with `-InstallDeps` to record it again.
`plugin-unverified` means the recorded hash cannot be trusted to describe the active plugin. That
holds when a newer copy sits beside the recorded install directory, as an update into a new version
folder leaves one, when the folder holding it could not be listed, or when the recorded folder
exists but could not be hashed. It also holds when the record has no usable hash or no install path.
Re-run the installer, which reads the plugin listing again and records the current copy afresh. Two
cases stay put. A broken record for a pinned third-party plugin is never rewritten, so delete that
entry from the sidecar by hand. A broken record for a first-party plugin that follows its marketplace
sha needs `-InstallDeps` when the marketplace sha differs from the manifest pin.

`unknown-key (name, ...)` means a top-level agent definition in `.claude/agents/`, shipped or written
by the project, declares a frontmatter key that Claude Code does not recognise. Claude Code ignores
such a key without an error, so a misspelling like `reasoning_effort` for `effort` silently runs the
agent at inherited session settings. The row is warn-only: it counts as needing attention, writes
nothing and refuses nothing. Fix the spelling the row names. The accepted keys are the ones the
Claude Code sub-agents docs list, plus core's own `writeScope`, in
`core/claude/agent-frontmatter-keys.json`. Keys are matched case-sensitively and only at the left
margin of the frontmatter block, so nested `hooks` entries and a colon inside a description are not
read as keys. A key written in quotes is read by its unquoted name. An `effort` value is never
judged, so `effort` on a haiku definition is not a finding.

Three more rows say the check did not cover a definition, so a clean audit is never read as a pass
for it. `agent-keys-unparsed` means a frontmatter line is not a key, a `#` comment, a blank line or an
indented or `- ` continuation of the key above it, or the opening `---` has no closing `---` line.
Fix that line or the markers and re-run `-Audit`. `agent-keys-unreadable` names one definition that
could not be read when another process holds it open. Make it readable and re-run
`-Audit`. The audit carries on with the other definitions. `agent-keys-unchecked` means the allowlist
file is missing, unparsable or empty in the core checkout, so no definition was vouched for. Restore
`core/claude/agent-frontmatter-keys.json` or update the core checkout, then re-run `-Audit`. A
definition that is empty or does not open with `---` has no frontmatter and is not a finding.

This is the mechanical half of the findings flow in CONTRIBUTING.md.
Run it periodically per project (SpaceMolt wires it into a `core_harvest` ceremony, see that
project's `docs/wiki/team-ceremonies.md`).

The same `pre-commit` hook also refuses staged content that carries a provider-shaped token or a
private key. That check needs no configuration and is on from the first commit. It fails closed: when
`grep` cannot run, or a built-in canary is not found, the commit is refused rather than passed. On a
refusal it names the file and never prints the matched value.

That check is the cheap first layer, and it only knows provider-shaped tokens. The second layer is a
CI job that runs Gitleaks over each pull request's commits (see Testing and merging). It adds the
generic and high-entropy secrets the local patterns skip, and it also scans commit messages and
touched paths. It catches a commit made with `--no-verify` or from a clone without the hook. Neither
layer replaces GitHub secret scanning and push protection, which is a per-repository setting this
harness cannot turn on for a project that installs it, so enable it on any repository that matters.

### This repo runs the harness on itself

Core installs into this repo's own `.claude/`, so the hooks and agent definitions it distributes
also govern work done here. That directory is gitignored: committing it would put a second copy
of `core/claude/` beside its source, and the two drift. A fresh clone has no hooks until you install
against the repo itself, which also points `core.hooksPath` at `.claude/hooks`, so the three git
hooks fire on every commit and push here.

```bash
pwsh install/Install-Harness.ps1 -Target .
```

That install records this checkout as its own `coreRepo`, and the publish helper never runs the cli of a
checkout whose branch is the work in progress. It resolves to the pinned clone at
`~/.claude-publish/tool` instead, the one `review-merge` runs from, and refuses until that clone exists.

Worth knowing before relying on that. Vale's prose pass inside `pre-commit` still only reports. Its
own check ends in an unconditional `exit 0`, documented in the file as advisory because of the
false-positive rate, and a probe staging six banned words and an em dash passes it. The
identity-string gate ahead of it is not advisory: it refuses a commit whose staged content, pending
author or committer identity, or branch name carries the operator's declared name, email,
workstation username, or hostname, and `pre-push` refuses the same channels, plus commit messages
and tag objects, over the whole range being pushed.

Both distinguish three states rather than two. With `~/.claude-account-identity.json` present and
readable they refuse as described. With it present and unreadable they refuse outright, because
something was declared and the gate cannot see it. With it absent they print a notice on every
commit saying identity checks are skipped, and let the commit through: a gate cannot protect an
identity nobody declared.

Until 2026-09-06 an absent file was treated as the unreadable case, which meant a fresh install
refused every commit in the project it was installed into. This paragraph described that behaviour
accurately and nobody read it as a defect, which is the argument for the note in the install section
above rather than a correction buried here.

## Account layer

The project installer above copies core into one repo's `.claude/`. The account layer is the
other half: the `~/.claude/` config that applies to every repo on a machine, which until now
existed only on the workstation where it was written. A guard that needs hand-registration on
every machine sits unregistered somewhere, and no distribution path is why one did.

One direction. Config is authored in `~/.claude/` on the canonical workstation, exported into
`account/claude/` here, and consumed elsewhere. A divergence on a receiving machine is a bug
rather than a fork to keep.

The account layer carries the kernel, the rules that apply in every project. Code-layer rules ship
from `core/claude/rules` and reach a project through `Install-Harness.ps1`.

### Keeping one machine's specifics out of the payload

The published payload is meant to be usable by someone who is not its author, so it should not name
one person's infrastructure: which reverse proxy runs where, a pinned version of a monitoring stack,
an SSH key filename, the incidents that produced a rule.

Any file whose name ends `.local.md` is the per-environment overlay. The exporter skips it on the
leaf name at any depth, and `.gitignore` covers the other half so a project installing the harness
cannot commit one either. So a rule that needs local particulars splits in two:

```
~/.claude/rules/change-management.md         generic, published
~/.claude/rules/change-management.local.md   this machine's specifics, never published
```

A suffix rather than a subdirectory, deliberately. Claude Code loads `~/.claude/rules/*.md` from that
directory, so moving content into a subdirectory would change whether it loads at all, which is a
behaviour change wearing a publishing decision's clothes. A sibling file loads exactly as before and
simply never travels.

The line to draw is not "does this name a product". A general invariant stays even when it names
one: Alpine images resolving `localhost` to IPv6 first, so a healthcheck wants `127.0.0.1`, helps
anyone who meets it. One operator's service inventory moves. The test is whether the sentence would
help a reader running entirely different infrastructure.

Export, on the canonical workstation only:

```
pwsh -NoProfile -File install/Export-Account.ps1
```

It mirrors an allowlisted subset of `~/.claude/` into `account/claude/`, folding this machine's
absolute paths into six placeholder tokens. A second export with nothing changed produces no
content diff, so `git diff account/claude` after a run is a usable review of what moved. Read
that with `git diff` and not `git status`: the export writes LF where a Windows checkout writes
CRLF, so a no-change re-export flips working-tree line endings and `git status` lists every file
it rewrote. The exporter refuses to write an `mcpServers` entry carrying anything the memory secret scanner
recognises, or a POSIX home path that no `{{WSL_HOME}}` fold reached. Where a WSL home did resolve,
a copied file still carrying that path after the fold stops the run the same way. On the exporting
workstation, once its clone opts in, a commit is also checked against a fresh export (see "The
payload check at commit" below).

ccstatusline keeps its widget layout outside `~/.claude/`, in `~/.config/ccstatusline/settings.json`
on every OS. The export carries that file as `account/claude/ccstatusline/settings.json`, or reads
the file `-CcstatuslineConfig` names instead. Its strings are folded the way `mcpServers` strings
are. Every string and key in it is checked against the memory secret scanner's patterns before
anything is written, so a token pasted into a widget refuses the export without printing the value,
and the written file then goes through every gate described below. A config that is not a JSON
object refuses the export. With no config at the source, a copy left by an earlier export is
removed.

It also refuses to finish at all when any file in the written payload still carries an identifying
string, in one of three classes: the workstation username, the operator's legal name, or a personal
email address. The username is derived from `$HOME`, or passed as `-AccountUser`, and redacted to a
neutral placeholder wherever it sits in a profile path, so a sentence naming this machine's layout
keeps its shape and stops naming a person. The other two cannot be derived, so they are declared in
`$HOME/.claude-account-identity.json`, or the file `-IdentityFile` names, as
`{"names": [...], "emails": [...]}`. That file sits outside both this repo and `~/.claude` on
purpose: a declaration list inside either one would publish the strings it exists to catch. Without
it the run warns and checks the username alone, which is a narrower gate rather than no gate.
A second declaration file is required rather than optional. `$HOME/.claude-personal-terms.json`, or
the file `-PersonalTermsFile` names, lists strings that are not identity strings but still have no
place in a public payload, project names for one, as `{"terms": [...], "excludeMcpServers": [...]}`.
A term found anywhere in a payload file's text or path, case-insensitive, refuses the export without
printing the term. A server named under `excludeMcpServers` is dropped before `mcp-servers.json` is
written, along with its `mcp__<name>` permission strings in `settings.account.json`. The export
refuses before writing anything when the file is missing, empty, malformed or declares no terms:
nothing about a project name can be derived from the environment the way the username can, so an
absent list would mean checking nothing.

Some things never travel at all. A plugin marketplace registered from a local source (a `directory`
or `file` source, or any absolute path) is dropped from `settings.account.json`, along with every
`enabledPlugins` entry that names it, and the run reports how many without naming them. A
`github`-sourced marketplace stays. `skills/synced/`, where plugins sync third-party skills, is
excluded from the payload and ignored by git, and so is any dot-prefixed directory under `skills/`
(Claude Code's deleted-skills bin, `skills/.trash/`, among them). If a dropped marketplace's path still turns up in any
payload file, or an absolute local path is left in `settings.account.json`, the export refuses the
same way it does for an identifying string. In `settings.account.json` that check covers drive
paths, UNC roots in either slash direction, Claude Code's `//` permission-path form, the Git Bash
`/d/` drive form, `file:` URIs and home directories. It does not cover a POSIX root outside a home,
such as `/srv` or `/opt`, because a pattern that broad would also match `/dev/null` in hook commands.

### The payload check at commit

The rule that `account/claude/` is generated and never hand-edited has a mechanical check on the
exporting workstation. `install/check-account-payload.sh` is chained into this repo's `pre-commit`
through the chain point described in the install section. The clone there opts in by copying the
check and the three exporter files it needs into the hook directory, then setting the key:

```
cp install/check-account-payload.sh install/Export-Account.ps1 install/AccountShared.ps1 install/Restore-ClaudeProject.ps1 .claude/hooks/
git config --local harness.preCommitChain check-account-payload.sh
```

Run the copy in the main checkout at a commit you have reviewed. The check runs the exporter
beside it, never the one in the work tree, so a branch that edits either script changes nothing a
commit runs until the copy is refreshed. Refresh it after any of the four files changes. A stale
copy fails closed: its export differs from the payload a newer exporter wrote, and the commit is
refused.

When a commit stages any path under `account/claude/`, the check runs a fresh export into a temp
directory and refuses the commit if a staged path differs from what the export wrote there. A
staged deletion of a file the export still writes refuses, and so does a staged file the export
does not write. File mode counts too: a staged change to the executable bit, or a file turned into
a symlink, refuses even when the bytes match. On a checkout with `core.filemode` false, a tracked
file keeps the mode HEAD has, the way `git add` does, so an unmodified export of a tracked
executable is not refused. Only the staged paths are compared, so drift elsewhere in the payload does not
block a commit that leaves it alone. The comparison runs through git's own filters: the export is
added to a throwaway repository carrying the staged `.gitattributes`, and blob ids and index modes are compared, so
a line-ending difference that `git add` would normalise away is not a mismatch. That `git add` runs
with `--force`, so no ignore rule, on the machine or inside the export, hides an exported file from
the comparison. A refusal names
the paths and never prints their contents, and the exporter's own output is not repeated.

A commit that stages nothing under `account/claude/` pays one `git diff` and is never refused by
this check. Where it does stage payload paths, the check fails closed. A machine with no
`~/.claude` source or no `pwsh` refuses, since a payload change that cannot be compared with a
fresh export cannot be told apart from a hand edit. An export that refuses, on an identifying
string or anything else, refuses the commit too, and so does an installed copy with no
`Export-Account.ps1` beside the check.

Install, on any machine, after a `git pull`:

```
pwsh -NoProfile -File install/Install-Account.ps1
```

It copies the payload over `~/.claude/`, expands five of the six tokens from the receiver's own
environment (`{{WSL_HOME}}` has no receiver-side answer, so an `mcpServers` entry carrying it is
skipped and named, as is any Windows-shaped entry on a non-Windows target), rewrites
PowerShell hook invocations for a non-Windows target, deep-merges
`settings.json` rather than replacing it (Claude Code writes that file itself, and an overwrite
would revert every `/plugin` toggle on every pull), adds missing `mcpServers` entries to
`~/.claude.json` without touching an existing one, and prints every command still carrying a
source-machine path. Prerequisites are `pwsh` 7 and git. The script runs the project installer's
preflight against the kernel entries in `core/claude/deps.json`. `bun`, and Git Bash on Windows, are
hard and refuse the install before anything is copied. `git`, `vale`, `python3`, `npm`, `node`,
`uvx`, `ccstatusline`, `op`, `bash` on Linux and, on a Linux box with no `npm`, `jq` each drive one
feature that fails open without it, so each gets a warning naming its install command (pinned, except git on Linux, which installs
unpinned through apt because the archive keeps only the current patched build), or saying to
install it by hand where it has no install command. Whether `npm` is there for `jq`'s purpose is the answer
`-NpmGlobal` or `npm root -g` gives, the same one that decides where the statusline points. `-InstallDeps` and `-WhatIf` work as
they do for the project installer. The kernel's user-scope plugins, `superpowers` among them, are
this script's to handle, with their content hashes recorded in `state/harness-plugin-hashes.json`
under the Claude home, a folder the exporter never copies. Separately, `npm root -g` fills the `{{NPM_GLOBAL}}` token: without
`npm` the two `ccstatusline` hook entries are dropped and `statusLine.command` is pointed at the shipped
statusline script for the platform instead. Where `npm` is present, those hook entries still expect
`ccstatusline` itself to be installed globally, so `node` can resolve it under the global
`node_modules` path rather than a project-local one.

ccstatusline's own config goes to `~/.config/ccstatusline/settings.json`, or to the path
`-CcstatuslineConfig` names, with its tokens expanded. The overwrite is gated on the file's format
`version`. ccstatusline rewrites that file when it upgrades, so a receiver that upgraded ahead of the
exporting workstation holds a newer format than the payload, and copying the payload over it would
downgrade it. The payload replaces the receiver's file only when its own version is an integer and
at least the receiver's. A receiver file with a newer version is kept, and so is one that cannot be
read, does not parse as a JSON object, or carries no integer version. Both cases warn. A payload
copy without an integer version is never installed, even where the receiver has no file. Without
`npm` the config is skipped, since no ccstatusline would read it.

Two limits follow from having no manifest, and both are intended. A hook entry deleted from
`settings.account.json` stays in a receiver's `settings.json`, because the merge only adds. And a
receiver's own edit to an installed file is reverted by the next install without comment.
`settings.local.json` is the per-machine escape hatch and never travels.

A file deleted from the layer would also stay on receivers, because the copy only overwrites. The
retire list, `install/account-retired.json`, is how that removal reaches a receiver:

```
{ "schemaVersion": 1, "retired": [ { "path": "rules/old.md", "reason": "Moved into the code layer." } ] }
```

Each path names a file under `rules/`, `agents/`, `skills/` or `hooks/`, and a skill is retired by
listing its `SKILL.md`. The installer validates every entry before it renames anything. A path that
is absolute, drive-qualified, written with backslashes, or climbs with `..` is refused with nothing
renamed. So is a path with a link out of the account home anywhere on the way to the item, and so is
a path that is a directory on the receiver or a link to one, since a renamed directory keeps
loading. A listed path that is itself a link to a file is different: the link is renamed and its
target is never touched. The installer renames the receiver's copy to `<path>.retired-<UTC stamp>`
and never deletes it, so a local edit survives. Claude Code loads only `*.md` from `rules/`, so the
renamed file stops loading. A rename never overwrites an earlier one, because a name collision
stops the run, and `-WhatIf` renames nothing. A list
that cannot be read or parsed stops the install, and so does a payload that still carries a listed
path. The rename runs after the dependency preflight and before the first copy.

When a rule moves from the account layer into a project layer, the receiver needs the project copy
before the account copy goes. So the update order on a receiver is `git pull`, then
`Install-Harness.ps1 -Target <project>` in each project that uses the harness, then
`Install-Account.ps1`. After a rename the installer prints that instruction again. The round trip and the
install into an empty home are both exercised by the Pester suites beside the scripts, in fixture
homes. Whether either script has yet been run for real on a second machine is not recorded in this
repository.

## Packs

`packs.json` is the one source for installable plugin packs. `bun tools/packs/cli.ts` generates from it a directory per pack under `packs/`, each holding a `.claude-plugin/plugin.json` and the pack's skills, agents and hook bundle copied to the default plugin paths, plus the marketplace manifest at `.claude-plugin/marketplace.json`. All of that is generated and never hand-edited. `bun tools/packs/cli.ts --check` lists any divergence and exits 1, and `bun test` runs the same check, so CI fails on a stale tree.

The layout is the smallest set that loads in both Claude Code and Copilot CLI, measured live in #254: one manifest in `.claude-plugin/`, components at their default paths, and no `skills`, `agents` or `hooks` field in it. The generator refuses what that measurement showed loading wrongly in one of the two without an error: a duplicate pack name, a skill whose frontmatter name differs from its directory, hooks that are not in Claude's format, and a `private` tier, since client packs belong in a private overlay and never in this repository. A pack's `dependsOn` is checked and kept in `packs.json`, but it is not written to a manifest, because neither CLI's handling of a dependency field has been measured.

Members are named by repo-relative path, and for skills that path is normally under `account/claude/`, which is itself generated by the export. So after an export that changes a member, run the generator and commit its output with the export. The copy installers above stay the route for the core layer. A pack is a second route to the same material for a machine that installs plugins. The marketplace install flow has not been run in either CLI. What has been run is the pack layout, loaded session-only through `--plugin-dir`.

## Testing and merging

Two suites, and the invocation of the second matters. The TypeScript hook tests run with `bun test`
from the repo root. The installer and account-layer tests are Pester, the `*.Tests.ps1` files under
`install/`, with one exception: the commit-time payload check, an `install/` shell script, is covered by
`test/account-payload-check.test.ts` under `bun test`. Each Pester suite runs as `pwsh -NoProfile -File install/<name>.Tests.ps1`. Never run one through
`pwsh -Command 'Invoke-Pester ...'`, which prints the failure and still exits 0, so anything chained
after it proceeds on a red run. CONTRIBUTING.md has the measurements behind that.

CI is one workflow, `.github/workflows/test.yml`. A Linux job runs `bun test ./test`. Separate jobs run
every Pester suite under `install/` end to end, one on Windows and one again on Linux, one step per
suite so a `run:` line names each individually. This repository's entry in the operator's hub config
is the source of truth for which of those jobs gate the pull request reviewer's own verification
state. `tools/pr-review/hub-config.example.json` shows that entry, the Linux Pester job included. The
reviewer counts a suite as covered only when `test.yml` at the pull request's base names it on a
`run:` line. It takes its verification state from what that entry's checks reported in the pull
request's own CI run on the head commit, so a check of the same name from any other run counts for
nothing.

The workflow also carries a Gitleaks secret scan that runs on pull requests only, configured by
`.gitleaks.toml` at the repo root. The binary is pinned by version and sha256 rather than run through
a third-party action. A canary step fails the job if the scanner cannot detect a planted secret, and
a finding is reported as file, line and rule, never the matched value. Gitleaks does not read commit
messages, so a separate step pipes each message and its touched paths through the same rules. Git
prints no content for a binary blob (any file with a NUL byte near its start), so the diff scan
cannot read one, so a further step pipes each such blob the range adds or modifies through the
same rules, and a binary that scans clean passes. The scan reads `.gitleaks.toml` from the pull request's base commit, never its head, and runs with the
working tree detached to the base commit and `--ignore-gitleaks-allow`, so a pull request cannot
allowlist its own secret through `.gitleaks.toml`, `.gitleaksignore` or an inline `gitleaks:allow`
comment. When the base has no config file, the built-in rules apply. The job
is one of that entry's required checks, so a failed or missing scan keeps the reviewer from approving. A pull
request that edits `.gitleaks.toml`, `.gitleaksignore` or a `.gitattributes` at any depth reads as incomplete, the same way an edit
under `.github/` or `.claude/`, or to this file, `CONTRIBUTING.md` or `tools/pr-review/README.md`, does. Adding the job to the "CI required" ruleset is an operator change made
once the job has run on a pull request.

`master` takes changes by pull request under two rulesets. The default ruleset requires one
approving review, a fresh one after any push, and a code-owner review on the paths
`.github/CODEOWNERS` assigns (configured, pending live verification under #235). Outside those paths the `tools/pr-review/` App's approval supplies
the review, except for a change the App never approves by design (its README lists those under "Limits"), which the operator merges by hand. On an owned path (hooks, agent definitions, rules, `install/`, `tools/pr-review/`, `tools/publish/`,
`test/` and the rest of that file's list) it is not meant to be enough. A code-owner review is also required, and
the only code owner is the operator, who authors these pull requests and whom GitHub bars from
approving them. Those merges go through the administrator bypass the operator orders, which GitHub
is configured to record as a rule-suite bypass (pending live verification under #235), and each one carries a comment in the pull request saying why. A
bypass merge also needs a passing `premerge` run (`tools/pr-review/cli.ts premerge`) on the head being
merged, and `tools/publish/cli.ts review-merge` runs it on the reviewed head before every merge.
It checks the channels the diff does not carry, namely the pull request's state, checks and
closing references, every commit's author, committer and message, and the pull request's title and
body, which no git hook ever sees. The
bypass skips only the default ruleset: its review rule (the approval, the code-owner review and the
last-push approval), its code quality rule and its Copilot review. It cannot skip the second
ruleset, "CI required", which has no bypass list. That ruleset requires the `bun test` job and the
Pester jobs on Windows and on Linux to pass (the reviewer requires these three and the secret scan),
blocks a merge on a CodeQL error-level alert or a security alert at high severity or higher, and
forbids force-pushing to or deleting `master`. It holds for every merge, the operator's included,
so a CI outage blocks every merge until the operator edits the ruleset. The bypass works only on a
pull request, so a direct push to `master` is refused for every writer, administrators included (an
administrator's push was tried and refused on 2026-12-25). An administrator can still edit the rulesets themselves. The bypass is policy, not
enforcement. Any agent shell that can mint the operator's token can run `gh pr merge --admin` and
skip the review rule, and no ruleset stops that. The code-owner rule is configured to stop the App's
approval from merging an enforcement path on its own, but it did not hold on pull requests 370 and
372 (#373). A push after approval dismisses it, and the
`tools/pr-review/` reviewer runs by hand rather than on a trigger, so a new push needs a fresh
manual run before the PR can merge again.

Merges go through `tools/publish/cli.ts review-merge`, which waits for CI, runs the App reviewer
and merges only on the App's APPROVE of the reviewed head. It reads CODEOWNERS at the base commit
and the files the merge changes on every run, once before `premerge` and once after it, and does not rely on GitHub's merge state to show an owned path,
because GitHub reported pull requests 370 and 372 as `CLEAN` on owned paths with only the App's
approval (#373). It refuses when it cannot tell whether a path is owned, and refuses an owned path
without `--allow-admin`, which is only for a merge the operator ordered. Under `--allow-admin` it
takes the administrator bypass on an owned path, whether GitHub reports `CLEAN` or `BLOCKED`, once it has
found a changed file owned by its current path, the App's approval as the latest review, and every
other active rule on `master` shown met, and posts the bypass rationale just before the merge, after
every check that can refuse. Under the current rulesets
it cannot show that, so it refuses and the operator merges those by hand. A COMMENT makes it
refuse, whatever its reasons: merging that pull request is an operator override, done by hand with a
bypass-rationale comment. The project installer denies raw `gh pr merge` in the Bash and PowerShell tools
of each project it installs into, which makes the tool the default route. A project that records
`allowRawPrMerge` in its manifest drops only the canonical merge rule, so its coordinator can merge
with `gh pr merge --admin --match-head-commit`, and only with the App's latest review on that head an
APPROVE, a passing `premerge` run with `--expect-head` on it, and the bypass-rationale comment posted
first, the conditions CONTRIBUTING.md sets. It does not change the point above: the deny list is
a tripwire against the common direct forms, not enforcement. `gh api` writes, the edit and comment
subcommands and shell wrappers such as `bash -c` are not matched, and an agent shell that can mint
the operator's token can still run `gh pr merge --admin` by one of those routes.
The review itself runs through the reviewer's hub (`tools/pr-review/hub.ts`). The
operator first has to make the changes
[`tools/pr-review/README.md`](tools/pr-review/README.md) lists under "Moving the operator's setup to
the hub", which also says which of them `review-merge` checks. It cannot merge a head the App reviewed in an earlier run.
[`tools/publish/README.md`](tools/publish/README.md) has the commands and the merge rule.
CONTRIBUTING.md carries the flow, and says when the administrator bypass is used instead.

## Source

This repo was extracted from `spacemolt`. For the original design writeup, see that project's `docs/wiki/anatomy-of-the-harness.md`.
