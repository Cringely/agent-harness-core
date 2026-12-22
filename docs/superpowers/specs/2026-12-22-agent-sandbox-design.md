# Agent sandbox: dedicated VM design (#236)

**Status:** revision 2, awaiting operator approval. Revision 2 follows a security review and a builder check. The operator chose the runner (option B, a dedicated VM) on 2026-12-22. Everything marked "coordinator call" is a default the operator may overturn.

**Base:** `b088340`. **Evidence:** vendor documentation, third-party reports and a read-only look at the target host. Nothing here has been built or tested.

This repository is public. Host names, addresses, VM IDs and account names live in an operator-held config file outside every checkout, never in this document, the code or an issue.

## Intent

Agents run today as the operator's own workstation account, often in bypass-permissions mode. An agent that is wrong, or steered by text it read, can reach SSH keys, the GitHub token, the password manager, every project on disk and the home network. The hooks in this repository catch known mistakes. They do not contain an agent.

The sandbox gives unattended coding runs a machine that holds nothing worth stealing and can reach almost nothing.

## Goals

1. A run cannot read workstation files, reach the home network, or use a GitHub, SSH or password-manager credential.
2. The model credential is never present in the VM where the agent runs.
3. Every run starts from the same clean state.
4. No workstation step checks out, opens or executes returned work before it is reviewed and merged.
5. Returned text never steers a session that holds a credential.
6. Results go through the existing publish checks, CI and App reviewer.
7. Any failure stops the run. Nothing falls back to running on the workstation.

## Non-goals for version 1

- Web research. It stays with agents that have no shell, such as `research-scout`. Leaving it out removes the web proxy and keeps open internet away from the sandbox. It can return as a second design.
- Any repository other than this one. Private repositories also need a different output path, because this one publishes before review.
- Interactive sessions, homelab administration, and work needing local MCP servers.
- Parallel runs, and Windows-only tests. CI keeps covering those tests.

## Anti-goals

- Putting a GitHub token in the worker "just for cloning" or "just for `gh`".
- Giving the runner hypervisor root, or a token that can create or reconfigure VMs.
- Checking out a returned change on the workstation to inspect it.
- Showing the coordinator the worker's own words "as data".
- Treating a missing result, parse error or timeout as success.

## Approaches

| Option | Trade-off | Outcome |
|---|---|---|
| A. Docker Sandboxes on the workstation | Network rules and credential proxy already exist. Needs a Docker account, and stops when the workstation is off | Coordinator recommended it. Operator declined |
| **B. Dedicated VM on a separate hypervisor** | Strongest separation from the workstation. We build and maintain the gateway and reset | **Chosen by the operator** |
| C. GitHub Actions or Claude cloud | Nothing local at risk. No built-in egress limit found for Actions, and Claude cloud skips user-level hooks and agents | Not chosen |

WSL2 was ruled out. Microsoft's [security model](https://wsl.dev/technical-documentation/security/) says it is "not a security sandbox for running untrusted code".

## Architecture

```
workstation                      Proxmox VE host, non-production
+-------------------+            +-----------------------------------------+
| runner            |--start,--->| API token for one VM                    |
|  start run        |  rollback  |                                         |
|  collect result   |---ssh----->| gateway VM --- isolated bridge --- worker|
|  check patch      |            | model broker    (no uplink)         VM  |
|  publish          |            +----|------------------------------------+
+-------------------+                 +--> model provider, TCP 443
```

### Worker VM

- Linux, 6 vCPU, 16 GB RAM, 60 GB disk (coordinator call). Tools are pinned: Claude Code, `git`, `bun`, PowerShell 7 and Pester. No `gh`, 1Password CLI or Docker socket.
- One network card, on a bridge with no physical port. It has no default route and no DNS resolver.
- The agent runs without sudo, but the design assumes it becomes root in the VM.
- No nested virtualization, device passthrough, shared folders or guest agent.
- The image holds the harness account payload from `account/claude/`. Plugins are baked in at pinned versions or disabled. A start script installs the project layer from the base commit before the agent starts. The operator's live `~/.claude` is never copied.
- A powered-off snapshot named `clean` is the starting point.

### Isolated bridge

The host has no IPv4 or IPv6 address on this bridge, IPv6 is disabled on it, and the host firewall drops all input arriving from it. Both parts matter: Linux can assign a bridge an IPv6 address by itself.

### Gateway VM

- A VM rather than a container, because it handles hostile traffic. IP forwarding is off, so nothing passes except through the broker.
- The Proxmox firewall controls it from outside: default drop both ways, filtering enabled on each network card, IP and MAC spoofing blocked, and one explicit VLAN.
- Outbound: DNS to one public resolver, and TCP 443. The 443 rule is limited to the provider's published addresses if those prove stable. Otherwise it allows public addresses except the home's own. No home-network address is allowed.
- Inbound: SSH from the workstation, and the broker port from the worker. The worker cannot reach its SSH port.
- It is rebuilt from its script monthly and after any suspected compromise (coordinator call). It is excluded from VM backups, because its disk holds the credential.

### Model broker

The worker points `ANTHROPIC_BASE_URL` at the broker and holds a dummy token. The broker accepts only what it recognizes and refuses the rest:

- one upstream host, and only the endpoints that create messages and count tokens
- known request fields, headers, beta flags and models
- tools the client runs itself. Provider-run tools, such as web search, web fetch, code execution and remote MCP, are refused
- images and documents sent inline. URL and stored-file sources are refused at any depth, because the provider would fetch them

It removes any credential the worker sends and adds the real one, so an attacker's account cannot receive data. It logs time, endpoint, status and size, never content or credentials.

**Lease.** The runner opens the broker for one run with a deadline and a token budget. The broker closes itself when either is used up, and after a restart it stays closed. This holds even if the workstation is off.

A Claude Code upgrade may need a broker update. Until then requests fail, which is the intended direction.

### Runner

A command-line tool in `tools/sandbox/`, written in TypeScript for Bun. Like `review-merge`, it runs only from a clean checkout at the default branch head, and from a working directory without `bunfig.toml` or `.env`.

**Start**
1. Refuse if the config is incomplete or another run is active.
2. Stop the worker and roll it back to `clean`. Wait for the Proxmox task to report success, then read the VM state back. Anything else refuses.
3. Probe one blocked destination from the worker and one from the gateway. If either answers, refuse.
4. Send the task and the files at the base commit. No `.git` directory, history, or ignored or untracked files.
5. Open the lease, eight hours by default (coordinator call), and start the job detached.

The job then continues if the workstation sleeps, reboots or disconnects. Starting the next job does need the workstation.

**Collect**
1. Close the lease.
2. Read the result files as byte streams with size and time limits. Limit and clean all SSH output too.
3. Stop the worker and roll it back. If that fails, report it. The next start repeats the rollback before anything runs.

**Access.** The runner has its own SSH key, with agent forwarding off and host keys pinned. On the gateway that key can reach the worker's SSH port, manage the lease and run one fixed probe, nothing else. The Proxmox token can view, start, stop and roll back the worker. It cannot create VMs, change hardware, change snapshots or touch another VM.

### What the coordinator sees

The worker's report could contain instructions aimed at the coordinator, which holds the operator's logins. So the coordinator receives only a checked result: a status code, counts, sizes, and changed paths that pass a character and length limit. The full report is saved for the operator.

The coordinator does not read a sandbox pull request's diff in a credentialed session. The App reviewer does, using a model with no tools.

### Patch gate

The worker returns one text patch. The process that parses it holds no GitHub token.

The gate applies it to a temporary Git index in a bare clone, never to files on disk, and inspects the resulting tree. It refuses:

- symlinks, submodules, binary files and new executable bits
- paths unsafe on Windows, and any path where the file or any parent folder matches an existing name except for letter case
- more than 100 changed files, or a diff over the App reviewer's 600,000-byte limit
- hidden or text-reordering characters in added lines. The list starts from `UNSAFE_CHARS` in `tools/pr-review/types.ts` and adds the gaps noted there: tag characters, variation selectors, the soft hyphen and the Mongolian vowel separator
- these paths at any depth, compared without letter case: `.git*`, `.github/`, `.claude/`, `.claude-plugin/`, `.vscode/`, `.idea/`, `.cursor/`, `.codex/`, `.agents/`, `.githooks/`, `.husky/`, `.env*`, `.mcp.json`, `.devcontainer/`, `.devcontainer.json`, `*.code-workspace`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `copilot-instructions.md`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `CODEX.md`, `bunfig.toml`, `package.json` and lockfiles
- `tools/sandbox/`, `tools/publish/`, `tools/pr-review/`, and both installed skill folders (`account/claude/skills/`, `core/claude/skills/`)

There is no override. Work on a refused path is done outside the sandbox, as today. An approval flag would not help, because agents on the workstation run as the operator and could set it.

### Publishing

A separate step holds the token and accepts only the tree the gate passed.

1. Create the commit from the tree, with the configured public identity.
2. Run the secret, identity, personal-term and commit-message checks explicitly from a pinned checkout. A fresh clone does not have them, and creating a commit from a tree does not trigger them. A missing check or missing term list refuses.
3. Push the branch, then open the pull request through the publish tool.

The title and commit subject come from the task. A model with no tools writes the summary from the diff, and the text passes the publish tool's scans. The worker's own words are not published.

**Later rounds.** If CI or the App reviewer finds a problem, a new run starts from the pull request's head commit. The runner fetches the CI logs and review findings and passes them straight to the worker. The coordinator sees only check names, results, and finding counts and severities, because a hostile test can print instructions into a log. The gate checks the full change against the default branch, and the push only adds commits to the same branch.

**Tests** run in the worker for feedback, then in existing CI on throwaway GitHub VMs. The workstation does not run them before merge. `CONTRIBUTING.md` currently says to run both suites before committing, so it changes with the runner.

## Model credential: prove this first

The first task tests a subscription token from `claude setup-token` behind the broker, with a dummy token in the worker. It must show that:

1. Claude Code completes a tool-using task this way.
2. Anthropic's terms permit it. The builder brings the wording to the operator, who decides.
3. The token can be revoked, and stops working when it is.

If any answer is no, the fallback is an API key in its own workspace with a spending limit. That adds per-use cost, so the operator decides. Putting the subscription token in the worker is not a fallback.

## Acceptance tests

Probes run as root in the worker. Each is first shown to succeed somewhere it should, so a broken probe cannot pass.

1. **Network:** the worker cannot reach the host (including by IPv6 link-local), the router, a home-network device, the gateway's SSH port or home-side address, a public address, or an external DNS name. As root on the gateway, with its own firewall off, the home network is still unreachable.
2. **Broker:** provider-run tools, URL sources, stored files, unknown fields and unknown headers are refused. A request with another API key does not use that key.
3. **Credential:** a search by token prefix finds nothing in the worker's files, environment or processes. A planted decoy proves the search works.
4. **Reset:** planted files are gone in the next run, including after a crashed run. A forced rollback failure prevents the next start.
5. **Patch gate:** every refused type and path is caught, including case-variant files, new files in case-variant folders, and nested copies. A payload that is first shown to fire on Windows never fires during collect, check or publish.
6. **Publishing:** a planted token, identity string and personal term are each refused before the push.
7. **Failure:** killing the runner, cutting power to the workstation, stopping the broker, losing the Proxmox API, reaching the deadline or budget, and returning a result that never ends. In each case the broker closes by its deadline and nothing is published.
8. **Token scope:** the Proxmox token is refused when it tries to change a network card, change the `clean` snapshot, or act on the gateway.
9. **Coordinator:** a report full of instructions reaches the operator's file and none of its text reaches the coordinator's output. The same holds for a CI log full of instructions.
10. **Real use:** one open issue goes from task to merged pull request, including one round of review fixes.

Tests 1 to 4 and 8 run again after a host, gateway or image change.

## Accepted residuals

- A hypervisor escape defeats the design. The host is non-production, but it runs other VMs and sits on the home network.
- A compromised gateway exposes the model credential and stays compromised until rebuilt.
- Whatever a run is given may become public. The repository is public, and the patch is pushed before review. Task text must hold nothing private.
- A harmful change could pass the App review, be merged and later run on the workstation. `CODEOWNERS` paths are merged by the operator by hand, but an agent holding the operator's token can bypass that, and no ruleset stops it.

## Open question for the operator

The decision log (2026-11-12, #318) accepts that the App reviewer's key shares a process with pull request text, until a repository "gains a writer the operator does not control". A sandboxed agent is assumed hostile, so it may count as one. The proposed answer is to accept this for version 1. The reviewer's model has no tools, so reaching the key would take a flaw in the reviewer's own code, not a persuasive diff. The planned process split (stage 1 of #146) removes the exposure and stays the next step for the reviewer. The alternative is to finish that split before the first sandbox pull request, which delays this work.

## Delivery order

1. Model credential test. Stop here if it fails.
2. Bridge, gateway, firewall and worker image, with tests 1 to 4 and 8.
3. Runner, patch gate and publishing, with tests 5 to 7 and 9. The same change adds `tools/sandbox/` and `tools/publish/` to `CODEOWNERS`.
4. Real-use test 10.
5. Guidance on which work must use the sandbox, plus a row per control in `docs/security-controls.md`.

Step 2 changes the host's network and firewall. The operator confirms first, and the current config is backed up. An agent prepares the scripts and the operator approves each run. Rollback is removing the two VMs, the bridge, the firewall rules and the token.

## Build method

The operator asked for this build to use the skill stacks in #368. A review of PStack, Pocock's skills and GStack at pinned commits found three PStack texts worth using, and no stack worth installing for this work. Superpowers and the existing reviewers keep running planning, test-first work and review.

Task briefs for steps 2 and 3 carry these methods:

- **Safe to repeat** (PStack). Each start, collect and image step reads the current state and moves it to the goal. It must be correct if run twice or after a crash at any point.
- **TypeScript rules** (PStack, adapted). Outside data is `unknown` until parsed, states are discriminated unions, and switches are exhaustive. Its advice to ignore unknown fields is dropped, because the broker must refuse them.
- **Prove the one fact** (PStack, one paragraph). Each security task names the fact its safety rests on and proves it by running code.
- **Fakes that must be hit** (GStack, idea only). Tests use local fakes of the Proxmox API and the model provider, and fail if a fake was never called. This covers failed rollbacks without the real host. It does not replace tests 1 to 4 and 8.
- **State and action table** (GStack, idea only). The plan lists every run and lease state against every action, with the expected result written before the code.

After the build, each method is kept or dropped on whether it changed a decision or caught a defect.

## Left to the builder

- Linux distribution, broker framework and config format.
- How images are built, provided it is scripted, pinned and repeatable.
- Disk limits that stop the worker filling shared storage.
- How line endings are kept stable between the exported files and the returned patch.
