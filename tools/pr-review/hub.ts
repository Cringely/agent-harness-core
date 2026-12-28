#!/usr/bin/env bun
// The hub (#146): the process that holds the App key and every other secret of the pull request
// reviewer, so that the two that read pull request text and post reviews (cli.ts phase-a and phase-b)
// never do. It is not part of core and nothing installs it.
//
//   bun <absolute path>/tools/pr-review/hub.ts refs --config <absolute path>
//   bun <absolute path>/tools/pr-review/hub.ts init-store --state <absolute path>
//   bun <absolute path>/tools/pr-review/hub.ts clear-refusal --state <absolute path> --repo owner/name --head <sha40>
//
// These three are the operator's. They need no secret, read no stdin and call nothing. pass, pr,
// guard-config and enroll refuse until they are built. The ones among them that need the secrets read
// them on stdin (frames.ts) and start with preflight() below.
//
// Every command refuses first when the working directory is one Bun could load code from (BUN-CWD in
// cli.ts). Exit codes: 0 done, 2 refused, 1 a usage error or anything unexpected. No message on stderr
// quotes an argument, a secret, a 1Password reference, a path or the config.

import type { KeyObject } from "node:crypto";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { parsePrivateKey } from "./app-auth";
import { allowlistedEnv } from "./child-env";
import { UsageError, requireNeutralCwd, stripControlChars } from "./cli";
import { frameRefs } from "./frames";
import { loadHubConfig } from "./hub-config";
import { initStore, openStore, type HubStore } from "./hub-store";
import { parseIdentityJson } from "./identity";
import { parsePublicScan, type PublicScan } from "./public-scan";
import { checkClaudeVersion } from "./runner";
import { loadHarnessStandards } from "./standards";
import { REPO_ROOT, toolState } from "./tool-state";
import { RefusalError, SHA_RE, parseRepo, type FileText, type HubConfig } from "./types";

const APP_ID_RE = /^[0-9]{1,12}$/;

// Everything the hub does outside its own memory and the store. A test passes its own, and nothing on
// the command line or in the environment reaches it.
export interface HubIo {
  cwd: () => string;
  stdin: { isTTY: boolean; read: () => Promise<string> };
  fetch: typeof fetch;
  spawn: (cmd: string[], opts: { cwd: string; env: Record<string, string>; stdin: string }) => Promise<{ exitCode: number; stdout: string }>;
  now: () => Date;
  toolState: () => { revision: string; dirty: boolean };
  checkCli: () => string | null;
  harnessStandards: () => FileText[];
}

export const REAL_IO: HubIo = {
  cwd: () => process.cwd(),
  stdin: { isTTY: Boolean(process.stdin.isTTY), read: () => Bun.stdin.text() },
  fetch,
  async spawn(cmd, { cwd, env, stdin }) {
    // A child's stderr can hold text GitHub sent, and nothing keeps a log of it yet, so it is dropped.
    const child = Bun.spawn(cmd, { cwd, env, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "ignore" });
    const stdout = await new Response(child.stdout).text();
    return { exitCode: await child.exited, stdout };
  },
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

// Every check that needs no network, so a refusal here costs no token and no request. `frames` is what
// parseSecretFrames() returned for frameNames(config). The store is opened last, because everything
// before it can refuse and an open store holds the lock.
export function preflight(config: HubConfig, frames: ReadonlyMap<string, string>, stateDir: string, io: HubIo): Preflight {
  const tool = readable(io.toolState, "the hub does not run from a git checkout it can read");
  if (tool.revision !== config.harness.pin) throw new RefusalError("the hub's checkout is not at the commit harness.pin names");
  if (tool.dirty) throw new RefusalError("the hub's checkout has uncommitted changes, untracked files included");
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

const USAGE = [
  "bun <absolute path>/tools/pr-review/hub.ts refs --config <absolute path>",
  "bun <absolute path>/tools/pr-review/hub.ts init-store --state <absolute path>",
  "bun <absolute path>/tools/pr-review/hub.ts clear-refusal --state <absolute path> --repo owner/name --head <sha40>",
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

function printRefs(args: readonly string[]): void {
  const loaded = loadHubConfig(absolutePath("refs", "config", flags("refs", args, ["config"]).config));
  if (!loaded.ok) throw new RefusalError(`the hub config is invalid (${loaded.reason})`);
  console.log(frameRefs(loaded.config).map(({ name, ref }) => `${name}\t${ref}`).join("\n"));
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

function runCommand(argv: readonly string[], io: HubIo): void {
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
    case "pr":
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
    runCommand(argv, io);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`usage error: ${error.message}\n\n${USAGE}`);
      return 1;
    }
    if (error instanceof RefusalError) {
      console.error(`refused: ${stripControlChars(error.message)}`);
      return 2;
    }
    console.error("error: the hub stopped on something it did not expect");
    return 1;
  }
}

if (import.meta.main) process.exit(await hubMain(process.argv.slice(2)));
