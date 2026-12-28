#!/usr/bin/env bun
// The hub (#146): the process that holds the App key and every other secret of the pull request
// reviewer, so that the two that read pull request text and post reviews (cli.ts phase-a and phase-b)
// never do. It is not part of core and nothing installs it.
//
//   bun <absolute path>/tools/pr-review/hub.ts refs --config <absolute path>
//   bun <absolute path>/tools/pr-review/hub.ts init-store --state <absolute path>
//   bun <absolute path>/tools/pr-review/hub.ts clear-refusal --state <absolute path> --repo owner/name --head <sha40>
//   <secret frames> | bun <absolute path>/tools/pr-review/hub.ts pass --config <absolute path> --state <absolute path>
//   <secret frames> | bun <absolute path>/tools/pr-review/hub.ts pr --config <absolute path> --state <absolute path> --repo owner/name --pr <n> [--expect-head <sha40>]
//
// The first three are the operator's. They need no secret, read no stdin and call nothing. pass reviews
// every pull request in the config's repositories that is ready for it, and pr the one it names. Both read
// the secrets on stdin (frames.ts), start with preflight() below, run one pull request at a time and print
// one HubLine (candidates.ts) for each. guard-config and enroll refuse until they are built.
//
// Every command refuses first when the working directory is one Bun could load code from (BUN-CWD in
// cli.ts). Exit codes: 0 done, 2 refused, 1 a usage error or anything unexpected. For pass and pr, 0 is
// every line posted or skipped, 2 at least one refused, 1 at least one error, also when a refusal then stops
// the command. No message on stderr quotes an argument, a secret, a 1Password reference or a path. Of the
// config a refusal quotes at most an App's name, which the README has the operator pick fit to print.

import type { KeyObject } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { AppTokenMinter, GITHUB_API, NotInstalledError, parsePrivateKey, type TokenProfile } from "./app-auth";
import { decideCandidate, formatHubLine, parsePhaseA, parsePhaseB, type CandidateFacts, type ChildEnd, type HubLine, type LineCode, type UnpostedLine, type UnpostedStatus } from "./candidates";
import { allowlistedEnv, requireQuietFetch } from "./child-env";
import { StaticTokenMinter, type ChildInput } from "./child-input";
import { UsageError, holdsPartOf, requireNeutralCwd, stripControlChars } from "./cli";
import { frameNames, frameRefs, readSecretFrames } from "./frames";
import { CandidateReader, RepoNameError } from "./github";
import { loadHubConfig } from "./hub-config";
import { initStore, isRefusalCode, openStore, type HubStore } from "./hub-store";
import { parseIdentityJson } from "./identity";
import { checkOutsideCheckout } from "./outside-checkout";
import { parsePublicScan, type PublicScan } from "./public-scan";
import { RUN_TIMEOUT_MS, checkClaudeVersion, killProcessTree } from "./runner";
import { loadHarnessStandards } from "./standards";
import { HIDDEN_FILES_NOTE, REPO_ROOT, toolState } from "./tool-state";
import { RefusalError, SHA_RE, WRONG_BOT_USER, parseRepo, type FileText, type HubConfig, type RepoPolicy } from "./types";

const APP_ID_RE = /^[0-9]{1,12}$/;

// Both phases read a pull request with some dozens of requests, one after another, and ten minutes is far
// more than those take. Phase A's limit has to leave its own limit on the model run room to end first,
// because phase A then still writes down why, and phase B posts that.
export const PHASE_B_TIMEOUT_MS = 10 * 60 * 1000;
export const PHASE_A_TIMEOUT_MS = RUN_TIMEOUT_MS + PHASE_B_TIMEOUT_MS;
// Of a child's stdout and of its stderr, each. A phase prints one line and at most one message.
const MAX_CHILD_OUTPUT_BYTES = 64 * 1024;

export interface SpawnOptions {
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  // Where the child's stderr goes. It can hold text GitHub sent, so it never goes to the hub's own output.
  stderrPath: string;
  timeoutMs: number;
}

// Everything the hub does outside its own memory and the store. A test passes its own, and nothing on
// the command line or in the environment reaches it.
export interface HubIo {
  cwd: () => string;
  stdin: { isTTY: boolean; read: () => Promise<string> };
  fetch: typeof fetch;
  spawn: (cmd: string[], opts: SpawnOptions) => Promise<ChildEnd>;
  now: () => Date;
  toolState: () => { revision: string; dirty: boolean };
  checkCli: () => string | null;
  harnessStandards: () => FileText[];
}

async function eachChunk(stream: ReadableStream<Uint8Array>, keep: (chunk: Uint8Array) => void): Promise<void> {
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_CHILD_OUTPUT_BYTES) throw new Error("the child printed too much");
    keep(chunk);
  }
}

// One child, to its end. When it runs too long or prints too much, it is killed with everything it started,
// and what it printed is dropped. A process it leaves behind that holds its output open counts as running.
async function spawnBounded(cmd: string[], { cwd, env, stdin, stderrPath, timeoutMs }: SpawnOptions): Promise<ChildEnd> {
  // Its own process group on POSIX, which is what killProcessTree() signals.
  const child = Bun.spawn(cmd, { cwd, env, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
  const stdout: Uint8Array[] = [];
  const finished = Promise.all([
    child.exited,
    eachChunk(child.stdout, (chunk) => stdout.push(chunk)),
    // By path and not through an open descriptor, so a chunk that arrives after the kill cannot land in
    // whatever file has that descriptor by then.
    eachChunk(child.stderr, (chunk) => appendFileSync(stderrPath, chunk, { mode: 0o600 })),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the child ran too long")), timeoutMs);
  });
  try {
    const [exitCode] = await Promise.race([finished, late]);
    return { exitCode, stdout: Buffer.concat(stdout).toString("utf8") };
  } catch {
    killProcessTree(child.pid);
    // Should taskkill be missing, at least the child itself ends here. The next phase waits for that.
    child.kill("SIGKILL");
    await child.exited;
    return { exitCode: null, stdout: "" };
  } finally {
    clearTimeout(timer);
  }
}

export const REAL_IO: HubIo = {
  cwd: () => process.cwd(),
  stdin: { isTTY: Boolean(process.stdin.isTTY), read: () => Bun.stdin.text() },
  fetch,
  spawn: spawnBounded,
  now: () => new Date(),
  toolState: () => toolState(REPO_ROOT, allowlistedEnv(process.env)),
  checkCli: () => checkClaudeVersion(),
  harnessStandards: () => loadHarnessStandards(),
};

export interface Preflight {
  // By App name in the config.
  keys: ReadonlyMap<string, { appId: string; key: KeyObject }>;
  identity: { names: string[]; emails: string[] };
  publicScan: PublicScan;
  // Open. The caller closes it.
  store: HubStore;
}

// Runs `read`, and turns any error into a refusal that repeats none of it: these can carry a path.
function readable<T>(read: () => T, refusal: string): T {
  try {
    return read();
  } catch {
    throw new RefusalError(refusal);
  }
}

function requirePinnedCheckout(config: HubConfig, io: HubIo): void {
  const tool = readable(io.toolState, "the hub does not run from a git checkout it can read");
  if (tool.revision !== config.harness.pin) throw new RefusalError("the hub's checkout is not at the commit harness.pin names");
  if (tool.dirty) throw new RefusalError(`the hub's checkout has uncommitted changes. ${HIDDEN_FILES_NOTE}`);
}

// Every check that needs no network, so a refusal here costs no token and no request. `frames` is what
// parseSecretFrames() returned for frameNames(config). The store is opened last, because everything
// before it can refuse and an open store holds the lock.
export function preflight(config: HubConfig, frames: ReadonlyMap<string, string>, stateDir: string, io: HubIo): Preflight {
  requirePinnedCheckout(config, io);
  readable(io.harnessStandards, "one of the harness standards is missing or empty in the hub's checkout");
  const cliProblem = io.checkCli();
  if (cliProblem !== null) throw new RefusalError(cliProblem);

  const frame = (name: string): string => {
    const content = frames.get(name);
    if (content === undefined) throw new RefusalError(`the ${name} frame is missing`);
    return content;
  };
  const keys = new Map(
    Object.keys(config.apps).map((name) => {
      const appId = frame(`app-id:${name}`);
      if (!APP_ID_RE.test(appId)) throw new RefusalError(`the app-id:${name} frame is not 1 to 12 digits and nothing else`);
      const key = parsePrivateKey(frame(`app-key:${name}`));
      if (!key.ok) throw new RefusalError(`the app-key:${name} frame is not an RSA private key in PEM form`);
      return [name, { appId, key: key.key }] as const;
    }),
  );
  const identity = parseIdentityJson(frame("identity"));
  if (!identity.ok) throw new RefusalError(`the identity frame ${identity.reason}`);
  const publicScan = parsePublicScan(frame("public-scan"));
  if (!publicScan.ok) throw new RefusalError(`the public-scan frame ${publicScan.reason}`);

  return { keys, identity: { names: identity.names, emails: identity.emails }, publicScan: publicScan.value, store: openStore(stateDir, io.now) };
}

interface Hub extends Preflight {
  config: HubConfig;
  stateDir: string;
  io: HubIo;
  // What no log may hold a part of: what the frames held, and each credential this process has sent.
  secrets: ReadonlySet<string>;
}

// No token could be minted for a repository. "installation" ends a pass: the App or its installation could
// not be read, or is not as it has to be, and nothing says the next repository's is any better.
class MintError extends Error {
  constructor(
    readonly code: "not-installed" | "installation",
    cause: unknown,
  ) {
    super(code, { cause });
  }
}

async function mint(hub: Hub, policy: RepoPolicy, profile: TokenProfile): Promise<string> {
  // The config names no App that is not declared, and preflight() put every declared one's key here.
  const { appId, key } = hub.keys.get(policy.app)!;
  try {
    return (await new AppTokenMinter({ appId, key, repo: policy.repo, profile, fetchImpl: hub.io.fetch, now: () => hub.io.now().getTime() }).mint()).token;
  } catch (error) {
    throw new MintError(error instanceof NotInstalledError ? "not-installed" : "installation", error);
  }
}

// A reader for one use, because a token lasts an hour and a review before the next use can take half of one.
async function readerFor(hub: Hub, policy: RepoPolicy): Promise<CandidateReader> {
  return new CandidateReader({ repo: policy.repo, minter: new StaticTokenMinter(await mint(hub, policy, "read")), fetchImpl: hub.io.fetch });
}

type Target = Pick<UnpostedLine, "repo" | "pr" | "head">;

const unposted = (target: Target, status: UnpostedStatus, code: LineCode): HubLine => ({
  ...target,
  status,
  code,
  event: null,
  counts: null,
  reviewId: null,
});

function runsDir({ stateDir }: Hub): string {
  const runs = join(stateDir, "runs");
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  // openStore() checked the state directory. runs may be a link that leads elsewhere.
  const location = checkOutsideCheckout(runs, "dir");
  if (!location.ok) throw new RefusalError(`the runs directory in the hub's state directory ${location.reason}`);
  return location.real;
}

// Where one review keeps its file, its logs and its children's working directories. The hub deletes none of
// it: a log is the only place the message behind a failed phase stays. It holds what the model wrote about
// a repository that may be private, so it is the operator's to delete.
function newRunDir(hub: Hub): string {
  return mkdtempSync(join(runsDir(hub), `${hub.io.now().toISOString().slice(0, 19).replace(/[-:]/g, "")}Z-`));
}

// Appends through one handle, and only when the path itself is a regular file and the one the handle has
// open. That refuses a link on Windows too, which has no O_NOFOLLOW. There, opening a link whose target is
// missing has by then created the target, empty. O_NONBLOCK makes the open of a named pipe that nothing
// reads fail instead of wait. The ids are bigints, because a number cannot hold every Windows file id.
function appendToRegularFile(path: string, text: string): void {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
  const fd = openSync(path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const atPath = lstatSync(path, { bigint: true });
    if (!opened.isFile() || !atPath.isFile() || atPath.dev !== opened.dev || atPath.ino !== opened.ino) throw new Error("not a regular file");
    appendFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

// The message behind a line about something that could not be read, one JSON object a line. It can hold text
// GitHub sent, so it goes to this file and never to the hub's own output. The repository's name and
// GitHub's address are left out of the search for a secret: the hub wrote them there itself, and an email
// address can share eight characters with them. A log that cannot be written stops nothing.
function logReason(hub: Hub, { repo, pr, head }: Target, code: string, error: unknown): void {
  const text = stripControlChars(error instanceof Error ? error.message : String(error));
  const searched = text.replaceAll(GITHUB_API, " ").replaceAll(repo, " ");
  const message = [...hub.secrets].some((secret) => holdsPartOf(searched, secret)) ? "(message withheld: it held part of a secret)" : text;
  try {
    appendToRegularFile(join(runsDir(hub), "hub.log"), `${JSON.stringify({ at: hub.io.now().toISOString(), repo, pr, head, code, message })}\n`);
  } catch {
    console.error("warning: the reason for a line could not be written to hub.log");
  }
}

// The line for something that could not be read. `unreadable` is the status when no other code fits.
function unread(hub: Hub, target: Target, error: unknown, unreadable: "skipped" | "error"): HubLine {
  const [status, code, reason] =
    error instanceof MintError
      ? ([error.code === "not-installed" ? "refused" : "error", error.code, error.cause] as const)
      : error instanceof RepoNameError
        ? (["refused", "repo-name", error] as const)
        : ([unreadable, "unreadable", error] as const);
  logReason(hub, target, code, reason);
  return unposted(target, status, code);
}

// Both phases of one review. A code a child printed is one of a closed list by the time it is used here.
async function runPhases(hub: Hub, policy: RepoPolicy, pr: number, head: string): Promise<HubLine> {
  const { io, config, identity, publicScan, store } = hub;
  const target = { repo: policy.repo, pr, head };
  const dir = newRunDir(hub);
  const artifact = join(dir, "model-run.json");

  const run = async (phase: "phase-a" | "phase-b", token: string): Promise<ChildEnd> => {
    const isA = phase === "phase-a";
    const cwd = join(dir, phase);
    mkdirSync(cwd, { mode: 0o700 });
    const input: ChildInput = { token, identity, entry: policy, botUserId: config.apps[policy.app]!.botUserId, publicScan: isA ? null : publicScan };
    const cmd = [process.execPath, join(REPO_ROOT, "tools", "pr-review", "cli.ts"), phase];
    cmd.push("--repo", policy.repo, "--pr", String(pr), "--expect-head", head, isA ? "--out" : "--artifact", artifact);
    const timeoutMs = isA ? PHASE_A_TIMEOUT_MS : PHASE_B_TIMEOUT_MS;
    try {
      return await io.spawn(cmd, { cwd, env: allowlistedEnv(process.env), stdin: JSON.stringify(input), stderrPath: join(dir, `${phase}.log`), timeoutMs });
    } catch {
      return { exitCode: null, stdout: "" };
    }
  };

  const a = parsePhaseA(await run("phase-a", await mint(hub, policy, "read")));
  if (a === null) return unposted(target, "error", "phase-a-failed");
  // Never recorded, whatever the code. The ones that are recorded are phase B's alone to decide.
  if (a.status === "refused") return unposted(target, "refused", a.code);
  // Again: the model run can take many minutes, and phase B is whatever code the checkout holds now.
  requirePinnedCheckout(config, io);
  // The token that can post exists only from here on. The file itself is phase B's to check: it holds text
  // the model wrote, and this process holds the key, so it does not read it.
  const b = parsePhaseB(await run("phase-b", await mint(hub, policy, "post")), head);
  if (b === null) return unposted(target, "error", "phase-b-failed");
  if (b.status === "error") return unposted(target, "error", b.code);
  if (b.code !== null) {
    if (isRefusalCode(b.code)) store.recordRefusal(policy.repo, head, b.code);
    return unposted(target, "refused", b.code);
  }
  return { ...target, status: "posted", code: null, event: b.event, counts: b.counts, reviewId: b.reviewId };
}

// One pull request, from its facts to its line. `expectHead` is the caller's, and null for a pass.
async function reviewPull(hub: Hub, policy: RepoPolicy, pr: number, expectHead: string | null): Promise<HubLine> {
  const { store, config } = hub;
  const { repo, app, dailyModelRuns } = policy;
  let head: string | null = null;
  try {
    let read: Omit<CandidateFacts, "recordedRefusal" | "capReached">;
    try {
      read = await (await readerFor(hub, policy)).facts(pr, policy, config.apps[app]!.botUserId);
    } catch (error) {
      return unread(hub, { repo, pr, head }, error, "skipped");
    }
    head = read.headSha;
    // First, because every other answer is about the head, and the caller asked about another one.
    if (expectHead !== null && head !== expectHead) return unposted({ repo, pr, head }, "refused", "expect-head");
    const decision = decideCandidate({ ...read, recordedRefusal: store.hasRefusal(repo, head), capReached: store.runsToday(repo) >= dailyModelRuns });
    if (!decision.candidate) return unposted({ repo, pr, head }, "skipped", decision.code);
    // Again for each review: a pass can take hours, and a phase starts from what the checkout holds then.
    requirePinnedCheckout(config, hub.io);
    // Counted before phase A starts, so a crash cannot make a run free. A phase A that fails in an outage,
    // before any model ran, has used one too, and the next pass tries that head again and uses another,
    // until the cap. That is accepted: the cap is there to bound what is spent, not to count it exactly.
    if (!store.reserveModelRun(repo, dailyModelRuns)) return unposted({ repo, pr, head }, "skipped", "daily-cap");
    return await runPhases(hub, policy, pr, head);
  } catch (error) {
    if (!(error instanceof MintError)) throw error;
    return unread(hub, { repo, pr, head }, error, "error");
  }
}

// The config's repositories in order, and each one's pull requests one after another. WRONG_BOT_USER ends
// the pass, because the hub then cannot see its own reviews and would post on every pull request again.
async function* passLines(hub: Hub): AsyncGenerator<HubLine> {
  for (const policy of hub.config.repos) {
    let pulls: number[];
    try {
      const reader = await readerFor(hub, policy);
      pulls = await reader.listOpenPulls(await reader.defaultBranch());
    } catch (error) {
      const line = unread(hub, { repo: policy.repo, pr: null, head: null }, error, "error");
      yield line;
      if (line.code === "installation") return;
      continue;
    }
    for (const pr of pulls) {
      const line = await reviewPull(hub, policy, pr, null);
      yield line;
      if (line.code === "installation" || line.code === WRONG_BOT_USER) return;
    }
  }
}

async function* oneLine(hub: Hub, policy: RepoPolicy, pr: number, expectHead: string | null): AsyncGenerator<HubLine> {
  yield await reviewPull(hub, policy, pr, expectHead);
}

function printRefusal(error: RefusalError): void {
  console.error(`refused: ${stripControlChars(error.message)}`);
}

// The secrets, the checks before a review, then the lines, each printed as soon as it is known. The store
// stays open, and so locked, from the first request to the last.
async function reviewWith(io: HubIo, config: HubConfig, stateDir: string, lines: (hub: Hub) => AsyncGenerator<HubLine>): Promise<number> {
  requireQuietFetch();
  const secrets = await readSecretFrames(io.stdin, frameNames(config));
  if (!secrets.ok) throw new RefusalError(secrets.reason);
  const ready = preflight(config, secrets.frames, stateDir, io);
  const { identity, publicScan } = ready;
  const held = new Set([...secrets.frames.values(), ...identity.names, ...identity.emails, ...publicScan.terms, ...publicScan.staleIds]);
  const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const credential = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /, "");
    if (credential) held.add(credential);
    return io.fetch(input, init);
  }) as typeof fetch;
  let exitCode = 0;
  try {
    for await (const line of lines({ ...ready, config, stateDir, io: { ...io, fetch: fetchImpl }, secrets: held })) {
      console.log(formatHubLine(line));
      if (line.status === "error") exitCode = 1;
      else if (line.status === "refused" && exitCode === 0) exitCode = 2;
    }
    return exitCode;
  } catch (error) {
    // The error line is already printed, and one makes the exit code 1 whatever ends the run.
    if (exitCode !== 1 || !(error instanceof RefusalError)) throw error;
    printRefusal(error);
    return 1;
  } finally {
    ready.store.close();
  }
}

const USAGE = [
  "bun <absolute path>/tools/pr-review/hub.ts refs --config <absolute path>",
  "bun <absolute path>/tools/pr-review/hub.ts init-store --state <absolute path>",
  "bun <absolute path>/tools/pr-review/hub.ts clear-refusal --state <absolute path> --repo owner/name --head <sha40>",
  "<secret frames> | bun <absolute path>/tools/pr-review/hub.ts pass --config <absolute path> --state <absolute path>",
  "<secret frames> | bun <absolute path>/tools/pr-review/hub.ts pr --config <absolute path> --state <absolute path> --repo owner/name --pr <n> [--expect-head <sha40>]",
].join("\n");

// Node's own message for a bad flag quotes it, so it is replaced.
function flags(command: string, args: readonly string[], names: readonly string[]): Record<string, string | undefined> {
  try {
    const options = Object.fromEntries(names.map((name) => [name, { type: "string" }] as const));
    return parseArgs({ args: [...args], options, strict: true, allowPositionals: false }).values as Record<string, string | undefined>;
  } catch {
    throw new UsageError(`${command} takes ${names.map((name) => `--${name}`).join(", ")} and nothing else`);
  }
}

function absolutePath(command: string, flag: string, value: string | undefined): string {
  if (value === undefined || !isAbsolute(value)) throw new UsageError(`${command} needs --${flag} <absolute path>`);
  return value;
}

function configAt(path: string): HubConfig {
  const loaded = loadHubConfig(path);
  if (!loaded.ok) throw new RefusalError(`the hub config is invalid (${loaded.reason})`);
  return loaded.config;
}

function printRefs(args: readonly string[]): void {
  const config = configAt(absolutePath("refs", "config", flags("refs", args, ["config"]).config));
  console.log(frameRefs(config).map(({ name, ref }) => `${name}\t${ref}`).join("\n"));
}

function createStore(args: readonly string[]): void {
  initStore(absolutePath("init-store", "state", flags("init-store", args, ["state"]).state));
  console.log("created an empty hub store");
}

function clearRefusal(args: readonly string[], io: HubIo): void {
  const { state, repo, head } = flags("clear-refusal", args, ["state", "repo", "head"]);
  const dir = absolutePath("clear-refusal", "state", state);
  if (repo === undefined || parseRepo(repo) === null) throw new UsageError("clear-refusal needs --repo owner/name");
  if (head === undefined || !SHA_RE.test(head)) throw new UsageError("clear-refusal needs --head as a 40-character lowercase hex commit SHA");
  const store = openStore(dir, io.now);
  let cleared: boolean;
  try {
    cleared = store.clearRefusal(repo, head);
  } finally {
    store.close();
  }
  console.log(cleared ? "cleared: the next pass may review that head again" : "nothing to clear: no refusal is recorded for that repository and head");
}

function runPass(args: readonly string[], io: HubIo): Promise<number> {
  const { config, state } = flags("pass", args, ["config", "state"]);
  const configPath = absolutePath("pass", "config", config);
  const stateDir = absolutePath("pass", "state", state);
  return reviewWith(io, configAt(configPath), stateDir, passLines);
}

function runPr(args: readonly string[], io: HubIo): Promise<number> {
  const { config: configFlag, state, repo, pr, "expect-head": expectHead } = flags("pr", args, ["config", "state", "repo", "pr", "expect-head"]);
  const configPath = absolutePath("pr", "config", configFlag);
  const stateDir = absolutePath("pr", "state", state);
  if (repo === undefined || parseRepo(repo) === null) throw new UsageError("pr needs --repo owner/name");
  if (pr === undefined || !/^[1-9][0-9]*$/.test(pr) || !Number.isSafeInteger(Number(pr))) throw new UsageError("pr needs --pr <positive integer>");
  if (expectHead !== undefined && !SHA_RE.test(expectHead)) throw new UsageError("pr needs --expect-head to be a 40-character lowercase hex commit SHA");
  const config = configAt(configPath);
  const policy = config.repos.find((candidate) => candidate.repo === repo);
  if (policy === undefined) throw new RefusalError("the hub config has no entry for that repository (lookup is exact, case included)");
  return reviewWith(io, config, stateDir, (hub) => oneLine(hub, policy, Number(pr), expectHead ?? null));
}

// The exit code. A command that returns none is done.
function runCommand(argv: readonly string[], io: HubIo): void | Promise<number> {
  const [command, ...args] = argv;
  if (command === "help" || command === "--help") return console.log(USAGE);
  requireNeutralCwd(io);
  switch (command) {
    case "refs":
      return printRefs(args);
    case "init-store":
      return createStore(args);
    case "clear-refusal":
      return clearRefusal(args, io);
    case "pass":
      return runPass(args, io);
    case "pr":
      return runPr(args, io);
    case "guard-config":
    case "enroll":
      throw new RefusalError(`${command} is not available yet`);
    default:
      throw new UsageError(command === undefined ? "no command given" : "unknown command");
  }
}

// An error nobody expected gets a fixed text. The phases print such a message and withhold it when it
// holds their token, but this process holds more kinds of secret than a check like that could cover.
export async function hubMain(argv: string[], io: HubIo = REAL_IO): Promise<number> {
  try {
    return (await runCommand(argv, io)) ?? 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`usage error: ${error.message}\n\n${USAGE}`);
      return 1;
    }
    if (error instanceof RefusalError) {
      printRefusal(error);
      return 2;
    }
    console.error("error: the hub stopped on something it did not expect");
    return 1;
  }
}

if (import.meta.main) process.exit(await hubMain(process.argv.slice(2)));
