#!/usr/bin/env bun
// This repository's pull request reviewer (#120), run by hand. Not part of core and not installed
// anywhere: nothing under install/ copies tools/.
//
// The App's private key is read only from stdin, piped from 1Password (operator ruling, 2026-09-11):
//   op read "<secret reference>" | bun <absolute path>/tools/pr-review/cli.ts review --pr <n> --app-id <id> --key-stdin --repo owner/name --config <absolute path> [--terms <absolute path>] [--post [--comment-only]] [--json] [--expect-head <sha40>]
//   op read "<secret reference>" | bun <absolute path>/tools/pr-review/cli.ts snapshot --pr <n> --app-id <id> --key-stdin --repo owner/name --config <absolute path> [--expect-head <sha40>]
// review without --post is a dry run. snapshot mints a token and reads the pull request, runs no model
// and posts nothing, and prints what the reviewer would be given plus the computed verification.
// --app-id may come from PR_REVIEW_APP_ID instead. #146: --terms is the operator's personal-term list,
// the file premerge reads. review refuses a public repository without it.
//
// #174: premerge runs the merge-hygiene checks (premerge.ts) through the gh CLI. It takes no key:
//   bun <absolute path>/tools/pr-review/cli.ts premerge --pr <n> --closes <n[,n...]|none> --terms <absolute path> [--repo owner/name] [--identity "<name> <email>"] [--expect-head <sha40>]
// Exit codes: 0 every channel passed, 2 blocked, 1 usage or runtime error.
//
// #146: phase-a is the half of a review that reads the pull request and runs the model. The hub starts
// it, with a token that can only read inside the JSON on stdin (child-input.ts), and it posts nothing:
//   bun <absolute path>/tools/pr-review/cli.ts phase-a --repo owner/name --pr <n> --expect-head <sha40> --out <absolute path>
// It prints {"status":"artifact"} and exits 0, or {"status":"refused","code":"<code>"} and exits 2. On
// anything it did not expect it prints no status and exits 1.
//
// #146: phase-b is the other half. It reads the file phase-a wrote and posts the review, with a token that
// can post inside the JSON on stdin, and it runs no model:
//   bun <absolute path>/tools/pr-review/cli.ts phase-b --repo owner/name --pr <n> --expect-head <sha40> --artifact <absolute path>
// It prints one PhaseBReport (phase-b.ts) as JSON and exits 0 when it posted, 2 when it refused. On
// anything it did not expect it prints no report and exits 1, and then it may have posted. When it did, and
// the configured botUserId is not the account GitHub names, it prints {"status":"error","code":"wrong-bot-user-id"}
// and exits 1.
//
// #146: the reviewed repository's policy (its required checks, CI workflow path and mode) comes from
// --config, the operator-only hub config outside every checkout (hub-config.ts). No repository has
// one built in. A repository without an entry in a valid file refuses before the key is read, and
// nothing is posted.
//
// BUN-CWD: Bun auto-loads bunfig.toml and .env from the current working directory rather than the
// script's own directory (live capture, 2026-09-11), and only from the literal cwd, never an
// ancestor directory (confirmed live, 2026-09-13). A pull request that added either at the
// repository root would otherwise run arbitrary code, or redirect where the network goes, inside the
// very process holding the App key. review and snapshot therefore refuse, before reading the key,
// when the working directory is (realpath-resolved) a repository checkout or anywhere under one, or
// when the working directory itself holds a bunfig.toml or .env* file regardless of where it sits --
// a worktree's parent clone root, a subst drive, or any other alias the first check does not name.
// The command line above invokes this file by its absolute path precisely so the working directory
// is free to be somewhere else, such as the operator's temp directory.
//
// Exit codes: 0 reviewed or snapshotted, 2 refused (nothing posted), 1 usage or runtime error,
// including any HTTP failure from GitHub. A posting run that exits 1 may have posted.

import type { KeyObject } from "node:crypto";
import { readdirSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AppTokenMinter, readPrivateKey } from "./app-auth";
import { allowlistedEnv, requireQuietFetch } from "./child-env";
import { StaticTokenMinter, readChildInput, type ChildInput } from "./child-input";
import { GitHubClient } from "./github";
import { resolveReviewer } from "./hub-config";
import { findIdentityHits, hubIdentity, loadIdentity, type IdentityDecl, type IdentityLoad } from "./identity";
import { readArtifactFile } from "./model-run";
import { checkOutPath, runModelPhase, writeArtifactFile } from "./phase-a";
import { phaseBReport, runPostPhase, thrownRefusalReport } from "./phase-b";
import { runReview, type ReviewOutcome } from "./pipeline";
import { PremergeReadError, evaluatePremerge, formatPremerge, ghPremergeSource, loadTerms, type PremergeSource } from "./premerge";
import { parsePublicScan, type PublicScan } from "./public-scan";
import { ClaudeCliRunner, checkClaudeVersion } from "./runner";
import { loadHarnessStandards } from "./standards";
import { REPO_ROOT, toolState } from "./tool-state";
import { RefusalError, SHA_RE, WRONG_BOT_USER, WrongBotUserError, parseRepo, type FileText, type PhaseRefusalCode, type PrSnapshot, type PrSource, type RepoPolicy, type ReviewPoster, type ReviewerRunner } from "./types";
import { verificationOf } from "./verdict";

// The repository this tool comes from: premerge's --repo default, and the origin tools/publish holds
// its own and the reviewer's checkout to. review and snapshot have no default repository.
export const DEFAULT_REPO = "Cringely/agent-harness-core";

export class UsageError extends Error {}

export type CliCommand =
  | { command: "help" }
  | {
      command: "review" | "snapshot";
      repo: string;
      pr: number;
      appId: string;
      post: boolean;
      commentOnly: boolean;
      json: boolean;
      // #155: the head the caller means to review or snapshot, if it knows one (a 40-character
      // lowercase hex commit SHA). null when --expect-head was not given.
      expectHead: string | null;
      // #146: the operator's hub config, an absolute path.
      configPath: string;
      // #146: review's personal-term list, an absolute path. null when --terms was not given, and
      // always for snapshot.
      termsPath: string | null;
    }
  | {
      command: "premerge";
      repo: string;
      pr: number;
      // The issues the pull request is expected to close, sorted. Empty means it must close none.
      closes: number[];
      termsPath: string;
      identity: { name: string; email: string };
      expectHead: string | null;
    }
  | {
      command: "phase-a";
      repo: string;
      pr: number;
      expectHead: string;
      // Where the model-run artifact goes, an absolute path.
      outPath: string;
    }
  | {
      command: "phase-b";
      repo: string;
      pr: number;
      expectHead: string;
      // The model-run artifact to post, an absolute path.
      artifactPath: string;
    };

const USAGE = [
  'op read "<secret reference>" | bun <absolute path>/tools/pr-review/cli.ts review --pr <n> --app-id <id> --key-stdin --repo owner/name --config <absolute path> [--terms <absolute path>] [--post [--comment-only]] [--json] [--expect-head <sha40>]',
  'op read "<secret reference>" | bun <absolute path>/tools/pr-review/cli.ts snapshot --pr <n> --app-id <id> --key-stdin --repo owner/name --config <absolute path> [--expect-head <sha40>]',
  'bun <absolute path>/tools/pr-review/cli.ts premerge --pr <n> --closes <n[,n...]|none> --terms <absolute path> [--repo owner/name] [--identity "<name> <email>"] [--expect-head <sha40>]',
  "bun <absolute path>/tools/pr-review/cli.ts phase-a --repo owner/name --pr <n> --expect-head <sha40> --out <absolute path>",
  "bun <absolute path>/tools/pr-review/cli.ts phase-b --repo owner/name --pr <n> --expect-head <sha40> --artifact <absolute path>",
].join("\n");

const IDENTITY_RE = /^([^<>\r\n]*[^<>\s]) <([^<>\s]+@[^<>\s]+)>$/;

// #174. --closes is required and has no empty form: "none" says the pull request must close
// nothing, so a forgotten value cannot read as "expect none". --identity defaults to the
// repository owner's GitHub noreply address.
function parsePremergeArgs(rest: readonly string[]): CliCommand {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...rest],
      options: {
        repo: { type: "string" },
        pr: { type: "string" },
        closes: { type: "string" },
        terms: { type: "string" },
        identity: { type: "string" },
        "expect-head": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values as Record<string, string | boolean | undefined>;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }

  if (typeof values.pr !== "string" || !/^[1-9][0-9]*$/.test(values.pr) || !Number.isSafeInteger(Number(values.pr))) {
    throw new UsageError("premerge needs --pr <positive integer>");
  }
  const repo = typeof values.repo === "string" ? values.repo : DEFAULT_REPO;
  const owner = parseRepo(repo);
  if (owner === null) throw new UsageError("premerge needs --repo as owner/name");

  if (typeof values.closes !== "string") throw new UsageError("premerge needs --closes <n[,n...]> or --closes none");
  let closes: number[] = [];
  if (values.closes !== "none") {
    const parts = values.closes.split(",");
    if (parts.some((part) => !/^[1-9][0-9]*$/.test(part) || !Number.isSafeInteger(Number(part)))) {
      throw new UsageError("premerge needs --closes to be a comma-separated list of issue numbers, or none");
    }
    closes = [...new Set(parts.map(Number))].sort((a, b) => a - b);
  }

  if (typeof values.terms !== "string" || !isAbsolute(values.terms)) throw new UsageError("premerge needs --terms <absolute path> to the personal-term list");

  let identity = { name: owner.owner, email: `${owner.owner}@users.noreply.github.com` };
  if (values.identity !== undefined) {
    const match = typeof values.identity === "string" ? IDENTITY_RE.exec(values.identity) : null;
    if (match === null) throw new UsageError('premerge needs --identity in the form "<name> <email>"');
    identity = { name: match[1]!, email: match[2]! };
  }

  let expectHead: string | null = null;
  if (values["expect-head"] !== undefined) {
    if (typeof values["expect-head"] !== "string" || !SHA_RE.test(values["expect-head"])) {
      throw new UsageError("premerge needs --expect-head to be a 40-character lowercase hex commit SHA");
    }
    expectHead = values["expect-head"];
  }

  return { command: "premerge", repo, pr: Number(values.pr), closes, termsPath: values.terms, identity, expectHead };
}

// #146: every flag is required. The caller is the hub, which always knows them all, and none takes a
// token: that comes on stdin.
function parsePhaseArgs(command: "phase-a" | "phase-b", rest: readonly string[]): CliCommand {
  const fileFlag = command === "phase-a" ? "out" : "artifact";
  let values: Record<string, string | undefined>;
  try {
    values = parseArgs({
      args: [...rest],
      options: { repo: { type: "string" }, pr: { type: "string" }, "expect-head": { type: "string" }, [fileFlag]: { type: "string" } },
      strict: true,
      allowPositionals: false,
    }).values as Record<string, string | undefined>;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { repo, pr, "expect-head": expectHead, [fileFlag]: path } = values;
  if (repo === undefined || parseRepo(repo) === null) throw new UsageError(`${command} needs --repo as owner/name`);
  if (pr === undefined || !/^[1-9][0-9]*$/.test(pr) || !Number.isSafeInteger(Number(pr))) throw new UsageError(`${command} needs --pr <positive integer>`);
  if (expectHead === undefined || !SHA_RE.test(expectHead)) throw new UsageError(`${command} needs --expect-head to be a 40-character lowercase hex commit SHA`);
  if (path === undefined || !isAbsolute(path)) throw new UsageError(`${command} needs --${fileFlag} <absolute path> for the model-run artifact`);
  const target = { repo, pr: Number(pr), expectHead };
  return command === "phase-a" ? { command, ...target, outPath: path } : { command, ...target, artifactPath: path };
}

export function parseCliArgs(argv: readonly string[], env: Record<string, string | undefined> = process.env): CliCommand {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help") return { command: "help" };
  if (command === "premerge") return parsePremergeArgs(rest);
  if (command === "phase-a" || command === "phase-b") return parsePhaseArgs(command, rest);
  if (command !== "review" && command !== "snapshot") throw new UsageError(`unknown command: ${command}`);

  const options: Parameters<typeof parseArgs>[0]["options"] = {
    repo: { type: "string" },
    pr: { type: "string" },
    "app-id": { type: "string" },
    "key-stdin": { type: "boolean" },
    "expect-head": { type: "string" },
    config: { type: "string" },
    ...(command === "review" ? { post: { type: "boolean" }, "comment-only": { type: "boolean" }, json: { type: "boolean" }, terms: { type: "string" } } : {}),
  };
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({ args: [...rest], options, strict: true, allowPositionals: false }).values as Record<string, string | boolean | undefined>;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }

  if (typeof values.pr !== "string" || !/^[1-9][0-9]*$/.test(values.pr) || !Number.isSafeInteger(Number(values.pr))) {
    throw new UsageError(`${command} needs --pr <positive integer>`);
  }
  const appId = typeof values["app-id"] === "string" ? values["app-id"] : env.PR_REVIEW_APP_ID;
  if (!appId) throw new UsageError(`${command} needs --app-id or PR_REVIEW_APP_ID`);
  if (values["key-stdin"] !== true) {
    throw new UsageError(`${command} reads the App key only from stdin: pass --key-stdin and pipe the key in from op read`);
  }
  if (values["comment-only"] === true && values.post !== true) throw new UsageError("--comment-only only applies with --post");

  // #155: optional on both commands. Absent leaves today's behaviour byte-identical (no check
  // downstream); present, it must already be shaped like a real commit SHA, the same check
  // github.ts applies to a fetched head, so a caller's typo is a usage error here rather than a
  // guaranteed mismatch refusal three network calls later.
  let expectHead: string | null = null;
  if (values["expect-head"] !== undefined) {
    if (typeof values["expect-head"] !== "string" || !SHA_RE.test(values["expect-head"])) {
      throw new UsageError(`${command} needs --expect-head to be a 40-character lowercase hex commit SHA`);
    }
    expectHead = values["expect-head"];
  }

  // #146: flags only, no environment fallback and no default for either. With a default --repo, an
  // operator who meant another repository's pull request and forgot the flag would get the default
  // repository's pull request of the same number reviewed, and with --post, approved.
  if (typeof values.repo !== "string") throw new UsageError(`${command} needs --repo <owner/name>, naming the repository to review`);
  if (typeof values.config !== "string" || !isAbsolute(values.config)) {
    throw new UsageError(`${command} needs --config <absolute path> to the hub config`);
  }

  if (values.terms !== undefined && (typeof values.terms !== "string" || !isAbsolute(values.terms))) {
    throw new UsageError(`${command} needs --terms to be an <absolute path> to the personal-term list`);
  }

  return {
    command,
    repo: values.repo,
    pr: Number(values.pr),
    appId,
    post: values.post === true,
    commentOnly: values["comment-only"] === true,
    json: command === "snapshot" || values.json === true,
    expectHead,
    configPath: values.config,
    termsPath: values.terms ?? null,
  };
}

// Names, paths, counts, SHAs and the repository's own facts only: the pull request's own text is
// untrusted and has no business in a smoke test's output. Its head branch name is left out for the
// same reason.
export function summarizeSnapshot(snapshot: PrSnapshot, policy: RepoPolicy): Record<string, unknown> {
  return {
    repo: snapshot.repo,
    number: snapshot.number,
    headSha: snapshot.headSha,
    baseSha: snapshot.baseSha,
    isOpen: snapshot.isOpen,
    changedFiles: snapshot.changedFiles,
    changedFilesComplete: snapshot.changedFilesComplete,
    uncoveredDiffPaths: snapshot.uncoveredDiffPaths,
    diffBytes: snapshot.diff === null ? null : Buffer.byteLength(snapshot.diff, "utf8"),
    headFiles: snapshot.headFiles.map((file) => file.path),
    omittedFiles: snapshot.omittedFiles,
    commitCount: snapshot.commitMessages.length,
    linkedIssues: snapshot.linkedIssues.map((issue) => issue.number),
    harnessStandards: snapshot.harnessStandards.map((file) => file.path),
    projectStandards: snapshot.projectStandards.map((file) => file.path),
    livingDocs: snapshot.livingDocs.map((file) => file.path),
    missingLivingDocs: snapshot.missingLivingDocs,
    repoId: snapshot.repoId,
    isPublic: snapshot.isPublic,
    defaultBranch: snapshot.defaultBranch,
    workflowPresent: snapshot.workflowText !== null,
    // #349: each per-check workflow other than ciWorkflowPath, by path, and whether it was present.
    extraWorkflowsPresent: Object.fromEntries(
      Object.entries(snapshot.extraWorkflowTexts ?? {}).map(([path, text]) => [path, text !== null]),
    ),
    ciPinProblems: snapshot.ciPinProblems,
    // Not the rest of snapshot.ci, which carries the head branch name.
    checkRuns: snapshot.ci.checkRuns,
    verification: verificationOf(snapshot, policy),
  };
}

// A11.1: distinguishes "the tool refused on purpose" from "the tool broke". Every deliberate
// refusal in this codebase throws RefusalError (github.ts's fork, default-branch and moved-pull-
// request checks; this file's cwd check; pipeline.ts's posting preconditions); anything else
// reaching the top-level handler below is a defect, not a gate.
export function exitCodeFor(error: unknown): number {
  return error instanceof RefusalError ? 2 : 1;
}

// A11.5: an allowlist, not a denylist. A denylist ("anything but refused exits 0") lets a status
// this file does not recognise exit 0 too, and Tasks 14-16's stop rules key on these exit codes.
function exitCodeForStatus(status: ReviewOutcome["status"]): number {
  if (status === "posted" || status === "dry-run") return 0;
  if (status === "refused") return 2;
  return 1;
}

// GitHub response text (a permission name, repository_selection, an API error body) can reach this
// file's console output by way of a thrown message; a control character embedded in it could corrupt
// or spoof what the operator's terminal shows (Task 10 review carry-forward). R11-7: C0 and DEL alone
// left the C1 range (U+0080-U+009F, including U+009B, an alternate CSI introducer) and the bidi
// override and isolate characters (U+202A-U+202E, U+2066-U+2069) untouched; \u007F-\u009F is DEL and
// all of C1 as one contiguous range. Tab, LF and CR pass through: ordinary formatting, and not
// something any of those GitHub fields has a reason to carry.
export function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, "");
}

// BUN-CWD (R11-1): realpath-resolves both sides before comparing, so a cwd reached through a
// symlink or an NTFS junction into the checkout still compares as the same physical directory
// rather than as two different path strings. realpathSync.native, not the JS wrapper, per the
// fix ruling; an unreadable path (already gone, or a dangling link) falls back to resolve() rather
// than throwing out of a security check. Paths are then `/`-joined and, on win32, case-folded, since
// a Windows checkout path and the live process cwd can differ only in case and still name the same
// directory. The trailing-separator join (`${root}/`) matters the same way parseRepo's exact-segment
// check does: without it, "E:/repo-other" would read as inside "E:/repo".
function realOrResolved(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function isCwdInsideRepo(cwd: string, repoRoot: string): boolean {
  const normalize = (path: string) => {
    const absolute = realOrResolved(path).replace(/\\/g, "/");
    return process.platform === "win32" ? absolute.toLowerCase() : absolute;
  };
  const root = normalize(repoRoot);
  const current = normalize(cwd);
  return current === root || current.startsWith(`${root}/`);
}

// BUN-CWD (R11-1): a worktree's checkout lives under a parent clone (`.claude/worktrees/`), so
// running from that parent's root is not "inside" this checkout by the path check above, yet Bun
// still auto-loads whatever bunfig.toml or .env* file sits in that root -- and a subst drive or a
// drive-root checkout has the same gap the other way, where `${root}/` never matches a subdirectory
// at all. The real invariant is narrower and simpler than "inside the checkout": Bun reads only the
// literal cwd, never an ancestor (live capture, 2026-09-11 and reviewer confirmation, 2026-09-13),
// so refusing whenever the cwd itself holds one of those files closes every one of those cases with
// one readdir, regardless of how the cwd relates to REPO_ROOT. A cwd that cannot be listed (removed,
// permission denied) refuses too: this function only ever reports a cwd as safe when it can prove
// nothing is there. Letter case is ignored, because Windows and macOS open BUNFIG.TOML and .ENV under
// the lowercase names Bun asks for.
export function cwdHasAutoloadFile(cwd: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(cwd);
  } catch {
    return true;
  }
  return entries.some((entry) => {
    const name = entry.toLowerCase();
    return name === "bunfig.toml" || name.startsWith(".env");
  });
}

// A11.7: the diagnostic is the claude child's raw stderr (runner.ts) and can quote a profile path or
// the account email; pipeline.ts already scans and blanks it into the outcome it returns (T8-1), but
// this is a second, independent check at the point of printing, so a caller that builds a
// ReviewOutcome by hand (this file's own tests do exactly that) cannot bypass it either.
export function reportOutcome(outcome: ReviewOutcome, json: boolean, identity: IdentityDecl): number {
  const diagnosticHits = outcome.reviewerDiagnostic !== null ? findIdentityHits(outcome.reviewerDiagnostic, identity) : [];
  const safeDiagnostic =
    outcome.reviewerDiagnostic === null
      ? null
      : diagnosticHits.length > 0
        ? `(diagnostic withheld: identifying strings: ${diagnosticHits.join(", ")})`
        : stripControlChars(outcome.reviewerDiagnostic);
  const safeRefusal = outcome.refusal === null ? null : stripControlChars(outcome.refusal);
  const safeOutcome: ReviewOutcome = { ...outcome, reviewerDiagnostic: safeDiagnostic, refusal: safeRefusal };

  if (json) {
    console.log(JSON.stringify(safeOutcome, null, 2));
  } else {
    console.log(safeOutcome.body);
    console.error(`status=${safeOutcome.status} event=${safeOutcome.event} computed=${safeOutcome.computedEvent}`);
    if (safeOutcome.refusal) console.error(`refused: ${safeOutcome.refusal}`);
    if (safeOutcome.posted) console.error(`posted: ${safeOutcome.posted.htmlUrl}`);
  }
  if (safeOutcome.reviewerDiagnostic) console.error(`reviewer diagnostic: ${safeOutcome.reviewerDiagnostic}`);
  return exitCodeForStatus(outcome.status);
}

// #167: the shape for a refusal that never reached a ReviewOutcome to hand reportOutcome above --
// every RefusalError runReview() surfaces, whether thrown by one of its own preconditions (no
// account email, an unclean checkout, since #155 a mismatched --expect-head) or by a call it makes
// on the way there (app-auth.ts's token-minting checks, github.ts's fork, base-branch and
// changed-mid-review checks), plus the snapshot command's own mismatch check below. Before this, a
// --json caller got empty stdout and a plain-text stderr line for these instead of the {status:
// "refused", ...} shape it parses for every refusal runReview returns rather than throws. Only
// status and refusal are filled in: no snapshot backs a thrown refusal, so there is no real event,
// verification or finding list to put in the rest of ReviewOutcome's shape without inventing one.
export function reportRefusal(message: string, json: boolean): number {
  const refusal = stripControlChars(message);
  if (json) {
    console.log(JSON.stringify({ status: "refused", refusal }, null, 2));
  } else {
    console.error(`refused: ${refusal}`);
  }
  return 2;
}

// #167: how main() turns a validated key into the client both commands fetch through. Pulled out
// of main() and put on the CliIo seam below so a test can hand back a PrSource/ReviewPoster that
// returns a chosen headSha with no App key or network call, which is what proves the
// --expect-head wiring (into runReview's options, and the snapshot command's own check) and the
// refusal shape above without needing a real installation. Optional and defaulted rather than
// added as a fourth required CliIo field: every existing test that builds a partial CliIo (the
// BUN-CWD and stdin-refusal tests below) never reaches this call, so requiring it there would
// break them for no reason.
function realBuildSource(
  repo: string,
  pr: number,
  appId: string,
  key: KeyObject,
  policy: RepoPolicy,
  harnessStandards: readonly FileText[],
): PrSource & ReviewPoster {
  // #146: one process still reads and posts, so both commands take the post profile until the hub
  // splits the run in two.
  return new GitHubClient({ repo, pr, policy, harnessStandards, minter: new AppTokenMinter({ appId, key, repo, profile: "post" }) });
}

// A seam over process-level effects (the real stdin read, and process.exit itself), so main() can be
// exercised without ever truly reading a console's stdin or truly terminating the test runner. cli.ts
// never passes an override in production; import.meta.main below relies on the default.
interface CliIo {
  cwd: () => string;
  exit: (code: number) => never;
  stdin: { isTTY: boolean; read: () => Promise<string> };
  buildSource?: (
    repo: string,
    pr: number,
    appId: string,
    key: KeyObject,
    policy: RepoPolicy,
    harnessStandards: readonly FileText[],
  ) => PrSource & ReviewPoster;
  // #195: same optional-and-defaulted shape as buildSource above. loadIdentity() already takes an
  // options bag that overrides the real profile (identity.ts), so a test that needs a chosen
  // IdentityDecl calls it itself and hands the closure here, rather than main() always reading the
  // account's real ~/.claude-account-identity.json and claude CLI state.
  loadIdentity?: () => IdentityLoad;
  // #146: same optional-and-defaulted shape, so a test can hand runReview a chosen reviewer result
  // with no claude process, which is what proves the entry's mode reaches the event.
  buildRunner?: () => ReviewerRunner;
  // #146: same optional-and-defaulted shape, so a test can make the load fail and see that the key
  // was never read.
  loadHarnessStandards?: () => FileText[];
  // #174: same optional-and-defaulted shape, so a test can hand premerge chosen facts with no gh call.
  buildPremergeSource?: (repo: string, pr: number) => PremergeSource;
  // #146: the two phases', same shape again. fetchImpl sits under the real GitHubClient, so a test sees every
  // request the command would send.
  fetchImpl?: typeof fetch;
  hubIdentity?: (declared: { names: string[]; emails: string[] }) => IdentityLoad;
  toolState?: () => { revision: string; dirty: boolean };
  checkCli?: () => string | null;
}

// #146: --terms as the public-repository scan. parsePublicScan judges the terms again, because loadTerms
// accepts an entry made only of characters this scan removes, and it alone judges what staleIds holds. A
// missing staleIds refuses, because a misspelled key looks the same and the ids would go unchecked. An
// empty list is how the operator says there are none.
function loadPublicScan(path: string): PublicScan {
  const file = loadTerms(path);
  if (!file.ok) throw new RefusalError(file.reason);
  if (file.staleIds === undefined) throw new RefusalError('the term file has no "staleIds" list, which a review needs even when it is empty');
  const scan = parsePublicScan(JSON.stringify({ terms: file.terms, staleIds: file.staleIds }));
  if (!scan.ok) throw new RefusalError(`the term file ${scan.reason}`);
  return scan.value;
}

// #174: the term list is loaded before GitHub is read, so a missing or empty list costs no network
// call. Every failure is exit 2 with a channel name and nothing read from the list or the pull
// request.
function runPremerge(parsed: Extract<CliCommand, { command: "premerge" }>, io: CliIo): number {
  const terms = loadTerms(parsed.termsPath);
  if (!terms.ok) {
    console.error(`premerge blocked: ${terms.reason}`);
    console.log(`PREMERGE BLOCKED  #${parsed.pr}`);
    return 2;
  }
  let facts;
  try {
    facts = (io.buildPremergeSource ?? ghPremergeSource)(parsed.repo, parsed.pr).read();
  } catch (error) {
    if (error instanceof PremergeReadError) {
      console.error(`premerge blocked: ${stripControlChars(error.message)}`);
      console.log(`PREMERGE BLOCKED  #${parsed.pr}`);
      return 2;
    }
    throw error;
  }
  const results = evaluatePremerge(facts, { repo: parsed.repo, closes: parsed.closes, identity: parsed.identity, expectHead: parsed.expectHead }, terms.terms);
  console.log(formatPremerge(parsed.pr, facts.headSha, results));
  return results.every((r) => r.ok) ? 0 : 2;
}

// BUN-CWD: the first thing every command does, the hub's (hub.ts) included. R11-9: the message names the
// general policy, not the absolute checkout path (which, under the user's own profile, would put the
// workstation username into stderr that later tasks paste into reports).
export function requireNeutralCwd(io: Pick<CliIo, "cwd">): void {
  if (isCwdInsideRepo(io.cwd(), REPO_ROOT) || cwdHasAutoloadFile(io.cwd())) {
    throw new RefusalError(
      "refusing to run: a reviewer command can hold the App key or a GitHub token, and Bun auto-loads bunfig.toml and .env files from the working directory; the working directory is either inside a repository checkout or itself holds one of those files, so invoke it from a directory with neither, outside every checkout",
      "working-directory",
    );
  }
}

// Whether text holds any eight characters in a row of the secret, or the whole of a shorter one. Less than
// the whole is looked for because an error can quote a copy that was cut short.
export function holdsPartOf(text: string, secret: string): boolean {
  const size = Math.min(8, secret.length);
  for (let i = 0; i + size <= secret.length; i++) if (text.includes(secret.slice(i, i + size))) return true;
  return false;
}

interface PhaseStart {
  input: ChildInput;
  identity: IdentityDecl;
  accountEmail: boolean;
  tool: { revision: string; dirty: boolean };
  github: GitHubClient;
}

// What a phase ends with: its one line on stdout, and for a refusal the message for stderr.
interface PhaseEnd {
  line: unknown;
  refusal: string | null;
}

// #146: what the two phases share. stdout carries the phase's one line and nothing else, because the hub
// parses it. The message of a refusal or an error goes to stderr, which the hub keeps in a private log: it
// can hold text GitHub sent. No stack is printed, and a message that holds eight or more characters in a
// row of the token is withheld. An unexpected error ends with exit 1 and no line, which the hub reads as a
// failed phase, never as a refusal. A WrongBotUserError alone has a line as well. checkFile runs before
// stdin is read, so a wrong path costs no token.
async function runPhase<Checked>(
  target: { repo: string; pr: number },
  io: CliIo,
  phase: { checkFile: () => Checked; run: (checked: Checked, start: PhaseStart) => Promise<PhaseEnd>; refusedLine: (code: PhaseRefusalCode) => unknown },
): Promise<number> {
  let token: string | null = null;
  const note = (kind: "refused" | "error", text: string) => {
    const message = stripControlChars(text);
    console.error(`${kind}: ${token !== null && holdsPartOf(message, token) ? "(message withheld: it held part of the token)" : message}`);
  };
  try {
    requireNeutralCwd(io);
    requireQuietFetch();
    const checked = phase.checkFile();
    const harnessStandards = loadHarnessStandards();
    const input = await readChildInput(io.stdin);
    if (!input.ok) throw new RefusalError(input.reason, "child-input");
    token = input.value.token;
    const identity = (io.hubIdentity ?? hubIdentity)(input.value.identity);
    if (!identity.ok) throw new RefusalError(identity.reason, "identity");
    // The claude CLI gives the model the account's email, so without it the check of the model's answer
    // would miss the one identifying string the model is known to see. As in runReview().
    if (identity.accountEmail !== true) {
      throw new RefusalError("the identity scan has no account email to scan for; log in to the claude CLI so its account state names an email address", "identity");
    }
    const tool = (io.toolState ?? (() => toolState(REPO_ROOT, allowlistedEnv(process.env))))();
    const github = new GitHubClient({ ...target, policy: input.value.entry, harnessStandards, minter: new StaticTokenMinter(token), fetchImpl: io.fetchImpl });
    const end = await phase.run(checked, { input: input.value, identity: identity.decl, accountEmail: identity.accountEmail, tool, github });
    console.log(JSON.stringify(end.line));
    if (end.refusal === null) return 0;
    note("refused", end.refusal);
    return 2;
  } catch (error) {
    if (!(error instanceof RefusalError)) {
      if (error instanceof WrongBotUserError) console.log(JSON.stringify({ status: "error", code: WRONG_BOT_USER }));
      note("error", error instanceof Error ? error.message : String(error));
      return 1;
    }
    console.log(JSON.stringify(phase.refusedLine(error.code)));
    note("refused", error.message);
    return 2;
  }
}

function runPhaseA(parsed: Extract<CliCommand, { command: "phase-a" }>, io: CliIo): Promise<number> {
  return runPhase({ repo: parsed.repo, pr: parsed.pr }, io, {
    checkFile: () => checkOutPath(parsed.outPath),
    async run(out, { input, identity, tool, github }) {
      const artifact = await runModelPhase(
        {
          source: github,
          runner: (io.buildRunner ?? (() => new ClaudeCliRunner()))(),
          identity,
          toolRevision: tool.revision,
          toolDirty: tool.dirty,
          policy: input.entry,
          checkCli: io.checkCli ?? (() => checkClaudeVersion()),
        },
        { expectHead: parsed.expectHead },
      );
      writeArtifactFile(out, artifact);
      return { line: { status: "artifact" }, refusal: null };
    },
    refusedLine: (code) => ({ status: "refused", code }),
  });
}

function runPhaseB(parsed: Extract<CliCommand, { command: "phase-b" }>, io: CliIo): Promise<number> {
  return runPhase({ repo: parsed.repo, pr: parsed.pr }, io, {
    checkFile: () => readArtifactFile(parsed.artifactPath),
    async run(artifact, { input, identity, accountEmail, tool, github }) {
      const outcome = await runPostPhase(
        {
          source: github,
          poster: github,
          identity,
          accountEmail,
          toolRevision: tool.revision,
          toolDirty: tool.dirty,
          policy: input.entry,
          publicScan: input.publicScan,
          botUserId: input.botUserId,
        },
        { expectHead: parsed.expectHead, pr: parsed.pr, artifact },
      );
      return { line: phaseBReport(outcome), refusal: outcome.refusal };
    },
    refusedLine: (code) => thrownRefusalReport(code, parsed.expectHead),
  });
}

// #195: buildSource and loadIdentity are left unset here rather than assigned their real
// implementations a second time -- main()'s own `io.buildSource ?? realBuildSource` and
// `io.loadIdentity ?? loadIdentity` already default to them, and REAL_IO is the one CliIo value
// that never overrides either, so the two defaults agreeing here as well as there was one default
// stated twice for the same case.
const REAL_IO: CliIo = {
  cwd: () => process.cwd(),
  exit: (code) => process.exit(code) as never,
  stdin: { isTTY: Boolean(process.stdin.isTTY), read: () => Bun.stdin.text() },
};

export async function main(argv: string[], io: CliIo = REAL_IO): Promise<number> {
  let parsed: CliCommand;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`usage error: ${stripControlChars(error.message)}\n\n${USAGE}`);
      return 1;
    }
    throw error;
  }
  if (parsed.command === "help") {
    console.log(USAGE);
    return 0;
  }

  // #146: the phases make the check below themselves, because their refusals print a line.
  if (parsed.command === "phase-a") return runPhaseA(parsed, io);
  if (parsed.command === "phase-b") return runPhaseB(parsed, io);

  // BUN-CWD: checked before anything else review or snapshot does, including reading the key --
  // snapshot mints and uses a real installation token exactly as review does.
  requireNeutralCwd(io);

  // #174: premerge holds no App key, but its environment carries a GitHub token that can merge, so
  // it shares the working-directory refusal above.
  if (parsed.command === "premerge") return runPremerge(parsed, io);

  // premerge is above this: gh sends its requests, not Bun.
  requireQuietFetch();

  // Before the key is read, so a repository with no valid policy entry costs no key read, no
  // token and no network call. resolveReviewer throws only RefusalError for a refusal, and its
  // messages carry no file path and no other repository from the file. An unusable --terms list
  // stops here too, under the same rule for its messages.
  let policy: RepoPolicy;
  let botUserId: number;
  let publicScan: PublicScan | null;
  try {
    ({ policy, botUserId } = resolveReviewer(parsed.repo, parsed.configPath));
    publicScan = parsed.termsPath === null ? null : loadPublicScan(parsed.termsPath);
  } catch (error) {
    if (error instanceof RefusalError) return reportRefusal(error.message, parsed.json);
    throw error;
  }

  // Also before the key is read: with a harness standards file missing there is no review to run.
  const harnessStandards = (io.loadHarnessStandards ?? loadHarnessStandards)();

  const key = await readPrivateKey(io.stdin);
  if (!key.ok) {
    console.error(`refused: ${stripControlChars(key.reason)}`);
    // Carry-forward from Task 10's review: readPrivateKey's internal stdin read can still be
    // pending when this refusal fires (a stdin that never closes only resolves via the internal
    // timeout, and the read itself keeps running), and that pending read would otherwise keep this
    // process alive past the exit code returned here. Exiting immediately, rather than only
    // returning a code for import.meta.main's own process.exit to act on once this promise settles,
    // means nothing downstream can end up waiting on that dangling read first.
    io.exit(2);
  }
  const github = (io.buildSource ?? realBuildSource)(
    parsed.repo,
    parsed.pr,
    parsed.appId,
    key.key,
    policy,
    harnessStandards,
  );

  // #167: wraps both commands, not only review's own runReview() call below -- github.snapshot()
  // can itself throw RefusalError (a fork or deleted-repo pull request, one not targeting the
  // default branch), and unguarded that reached import.meta.main's plain-text handler even for the
  // snapshot command, whose own --json is always true (parseCliArgs above).
  try {
    if (parsed.command === "snapshot") {
      const snap = await github.snapshot();
      // #155: snapshot never posts, so this only ever refuses a print, but it lets a wrapper that
      // pinned a head confirm before it decides whether to run review at all.
      if (parsed.expectHead !== null && parsed.expectHead !== snap.headSha) {
        return reportRefusal(`refusing to snapshot: the pull request's head is ${snap.headSha}, not the expected ${parsed.expectHead}`, parsed.json);
      }
      console.log(JSON.stringify(summarizeSnapshot(snap, policy), null, 2));
      return 0;
    }

    const identity = (io.loadIdentity ?? loadIdentity)();
    if (!identity.ok) {
      console.error(`refused: ${stripControlChars(identity.reason)}`);
      return 2;
    }
    if (!identity.declared) {
      console.error(
        "warning: ~/.claude-account-identity.json is absent, so the review body is checked only for the username, the hostname and any email in the claude CLI's account state",
      );
    }
    const tool = (io.toolState ?? toolState)();
    const outcome = await runReview(
      {
        source: github,
        runner: (io.buildRunner ?? (() => new ClaudeCliRunner()))(),
        poster: parsed.post ? github : null,
        identity: identity.decl,
        // A11.6: without this, ReviewDeps.accountEmail defaults to undefined, and pipeline.ts's
        // posting precondition (deps.accountEmail !== true) refuses every posting run regardless of
        // whether the claude CLI's account state actually named an email.
        accountEmail: identity.accountEmail,
        toolRevision: tool.revision,
        toolDirty: tool.dirty,
        policy,
        publicScan,
        botUserId,
      },
      // #146: runReview() holds the run to the entry's mode as well, whether or not the flag was given.
      { commentOnly: parsed.commentOnly, expectHead: parsed.expectHead },
    );
    return reportOutcome(outcome, parsed.json, identity.decl);
  } catch (error) {
    // #167: this catches every RefusalError either command surfaces on the way here -- runReview()'s
    // own preconditions (no account email, an unclean checkout, #155's expect-head mismatch), one
    // thrown by a call it makes along the way (app-auth.ts's token-minting checks, github.ts's fork,
    // base-branch and changed-mid-review checks), and the same github.ts checks reached through
    // github.snapshot() for the snapshot command above -- every refusal runReview returns rather than
    // throws already reaches reportOutcome above. Without this catch, a --json caller got empty
    // stdout and a stderr line for any of these, unlike every refusal runReview returns.
    if (error instanceof RefusalError) return reportRefusal(error.message, parsed.json);
    throw error;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`error: ${stripControlChars(error instanceof Error ? error.message : String(error))}`);
      process.exit(exitCodeFor(error));
    },
  );
}
