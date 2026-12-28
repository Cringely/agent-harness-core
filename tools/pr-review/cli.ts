#!/usr/bin/env bun
// The parts of the pull request reviewer (#120) that hold no App key, run by hand or by the hub. Not part
// of core and not installed anywhere: nothing under install/ copies tools/. The process that holds the App
// key is hub.ts, which starts phase-a and phase-b below.
//
// #174: premerge runs the merge-hygiene checks (premerge.ts) through the gh CLI. It takes no key:
//   bun <absolute path>/tools/pr-review/cli.ts premerge --pr <n> --closes <n[,n...]|none> --repo owner/name --terms <absolute path> [--identity "<name> <email>"] [--expect-head <sha40>]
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
// BUN-CWD: Bun auto-loads bunfig.toml and .env from the current working directory rather than the
// script's own directory (live capture, 2026-09-11), and only from the literal cwd, never an
// ancestor directory (confirmed live, 2026-09-13). A pull request that added either at the
// repository root would otherwise run arbitrary code, or redirect where the network goes, inside the
// very process holding a token, or the App key in hub.ts. Every command therefore refuses first, before
// it reads any secret, when the working directory is (realpath-resolved) a repository checkout or
// anywhere under one, or when the working directory itself holds a bunfig.toml or .env* file regardless
// of where it sits -- a worktree's parent clone root, a subst drive, or any other alias the first check
// does not name. The command lines above invoke this file by its absolute path precisely so the working
// directory is free to be somewhere else, such as the operator's temp directory.

import { readdirSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { allowlistedEnv, requireQuietFetch } from "./child-env";
import { StaticTokenMinter, readChildInput, type ChildInput } from "./child-input";
import { GitHubClient } from "./github";
import { hubIdentity, type IdentityDecl, type IdentityLoad } from "./identity";
import { readArtifactFile } from "./model-run";
import { checkOutPath, runModelPhase, writeArtifactFile } from "./phase-a";
import { phaseBReport, runPostPhase, thrownRefusalReport } from "./phase-b";
import { PremergeReadError, evaluatePremerge, formatPremerge, ghPremergeSource, loadTerms, type PremergeSource } from "./premerge";
import { ClaudeCliRunner, checkClaudeVersion } from "./runner";
import { loadHarnessStandards } from "./standards";
import { REPO_ROOT, toolState } from "./tool-state";
import { RefusalError, SHA_RE, WRONG_BOT_USER, WrongBotUserError, parseRepo, type PhaseRefusalCode, type ReviewerRunner } from "./types";

export class UsageError extends Error {}

export type CliCommand =
  | { command: "help" }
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
  'bun <absolute path>/tools/pr-review/cli.ts premerge --pr <n> --closes <n[,n...]|none> --repo owner/name --terms <absolute path> [--identity "<name> <email>"] [--expect-head <sha40>]',
  "bun <absolute path>/tools/pr-review/cli.ts phase-a --repo owner/name --pr <n> --expect-head <sha40> --out <absolute path>",
  "bun <absolute path>/tools/pr-review/cli.ts phase-b --repo owner/name --pr <n> --expect-head <sha40> --artifact <absolute path>",
].join("\n");

const IDENTITY_RE = /^([^<>\r\n]*[^<>\s]) <([^<>\s]+@[^<>\s]+)>$/;

// #174. --closes is required and has no empty form: "none" says the pull request must close
// nothing, so a forgotten value cannot read as "expect none". --repo is required too, because the pull
// request of the same number in some default repository would be checked otherwise. --identity
// defaults to the repository owner's GitHub noreply address.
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
  const { repo } = values;
  const owner = typeof repo === "string" ? parseRepo(repo) : null;
  if (typeof repo !== "string" || owner === null) throw new UsageError("premerge needs --repo as owner/name");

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

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help") return { command: "help" };
  if (command === "premerge") return parsePremergeArgs(rest);
  if (command === "phase-a" || command === "phase-b") return parsePhaseArgs(command, rest);
  throw new UsageError(`unknown command: ${command}`);
}

// A11.1: distinguishes "the tool refused on purpose" from "the tool broke". Every deliberate
// refusal in this codebase throws RefusalError (github.ts's fork, default-branch and moved-pull-
// request checks; this file's cwd check; pipeline.ts's posting preconditions); anything else
// reaching the top-level handler below is a defect, not a gate.
export function exitCodeFor(error: unknown): number {
  return error instanceof RefusalError ? 2 : 1;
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

// A seam over process-level effects, so main() can be exercised without the real stdin or working
// directory. import.meta.main below passes none, so production uses the defaults. The fields after stdin
// are optional and defaulted where they are used, and a test sets only the ones it needs.
interface CliIo {
  cwd: () => string;
  stdin: { isTTY: boolean; read: () => Promise<string> };
  // #174: lets a test hand premerge chosen facts with no gh call.
  buildPremergeSource?: (repo: string, pr: number) => PremergeSource;
  // #146: the two phases'. buildRunner is phase A's alone. fetchImpl sits under the real GitHubClient, so a
  // test sees every request the command would send.
  buildRunner?: () => ReviewerRunner;
  fetchImpl?: typeof fetch;
  hubIdentity?: (declared: { names: string[]; emails: string[] }) => IdentityLoad;
  toolState?: () => { revision: string; dirty: boolean };
  checkCli?: () => string | null;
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

const REAL_IO: CliIo = {
  cwd: () => process.cwd(),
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

  // #174: premerge holds no App key, but its environment carries a GitHub token that can merge, so it
  // shares the working-directory refusal of every other command.
  requireNeutralCwd(io);
  return runPremerge(parsed, io);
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
