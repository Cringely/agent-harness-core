// Tests for tools/pr-review/hub.ts (#146), the process that holds the App key and every other secret.
// Whatever stops it must stop it before a request to GitHub, leave the store unlocked, and say nothing
// of what it was handed.

import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { allowlistedEnv } from "../tools/pr-review/child-env";
import { frameNames, parseSecretFrames } from "../tools/pr-review/frames";
import { REAL_IO, hubMain, preflight, type HubIo } from "../tools/pr-review/hub";
import { parseHubConfig } from "../tools/pr-review/hub-config";
import { LOCK_FILE, STORE_FILE, initStore, openStore } from "../tools/pr-review/hub-store";
import { CLAUDE_CLI_VERSION } from "../tools/pr-review/runner";
import { REPO_ROOT } from "../tools/pr-review/tool-state";
import { RefusalError, type HubConfig } from "../tools/pr-review/types";
import { configWith, entry } from "./pr-review-policy-fixture";

const TMP = mkdtempSync(join(tmpdir(), "pr-review-hub-"));
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});
const freshDir = () => mkdtempSync(join(TMP, "d-"));

const PIN = "c".repeat(40);
const HEAD = "a".repeat(40);
const REPO = "owner/example";
const REFS = { id: "op://vault/app/zebra-id", key: "op://vault/app/zebra-key", identity: "op://vault/person/zebra", scan: "op://vault/terms/zebra" };
const CONFIG_TEXT = configWith([entry()], {
  harness: { repo: "owner/harness", pin: PIN },
  apps: { reviewer: { appIdRef: REFS.id, keyRef: REFS.key, botUserId: 1001 } },
  identityRef: REFS.identity,
  publicScanRef: REFS.scan,
});
function configOf(text: string): HubConfig {
  const parsed = parseHubConfig(text);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.config;
}
const CONFIG = configOf(CONFIG_TEXT);

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string;
const EC_PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const SECRETS: Record<string, string> = {
  "app-id:reviewer": "1234567",
  "app-key:reviewer": PEM,
  identity: '{"names":["Fixture Person"],"emails":["fixture@example.test"]}',
  "public-scan": '{"terms":["walrus"],"staleIds":["abcdef1"]}',
};

let state = "";
let calls = { fetch: 0, spawn: 0, stdin: 0 };
beforeEach(() => {
  state = freshDir();
  calls = { fetch: 0, spawn: 0, stdin: 0 };
});

function io(overrides: Partial<HubIo> = {}): HubIo {
  const cwd = freshDir();
  return {
    cwd: () => cwd,
    stdin: { isTTY: false, read: async () => (calls.stdin++, "") },
    fetch: (async () => (calls.fetch++, new Response("{}"))) as unknown as typeof fetch,
    spawn: async () => (calls.spawn++, { exitCode: 0, stdout: "" }),
    now: () => new Date("2026-12-28T12:00:00Z"),
    toolState: () => ({ revision: PIN, dirty: false }),
    checkCli: () => null,
    harnessStandards: () => [{ path: "a.md", content: "a" }],
    ...overrides,
  };
}

// Everything a command prints, and its exit code.
async function run(argv: string[], hubIo: HubIo = io()): Promise<{ code: number; out: string; err: string }> {
  const lines = { out: [] as string[], err: [] as string[] };
  const log = spyOn(console, "log").mockImplementation((...args) => void lines.out.push(args.join(" ")));
  const error = spyOn(console, "error").mockImplementation((...args) => void lines.err.push(args.join(" ")));
  try {
    const code = await hubMain(argv, hubIo);
    return { code, out: lines.out.join("\n"), err: lines.err.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

function writeConfig(text = CONFIG_TEXT): string {
  const path = join(freshDir(), "hub-config.json");
  writeFileSync(path, text);
  return path;
}

const storedAs = (part: object = {}) => ({ version: 1, refusals: {}, runs: {}, ...part });
const onDisk = () => JSON.parse(readFileSync(join(state, STORE_FILE), "utf8"));

describe("preflight()", () => {
  const frames = (overrides: Record<string, string> = {}) => new Map(Object.entries({ ...SECRETS, ...overrides }));
  const without = (name: string) => new Map([...frames()].filter(([key]) => key !== name));

  function refusalOf(given: ReadonlyMap<string, string>, hubIo: HubIo, config = CONFIG): string {
    try {
      preflight(config, given, state, hubIo);
    } catch (error) {
      expect(error).toBeInstanceOf(RefusalError);
      return (error as Error).message;
    }
    throw new Error("preflight passed");
  }

  test("hands back the parsed secrets and an open store, with no GitHub call and no child", () => {
    initStore(state);
    const ready = preflight(CONFIG, frames(), state, io());
    const app = ready.keys.get("reviewer")!;
    expect([[...ready.keys.keys()], app.appId]).toEqual([["reviewer"], "1234567"]);
    expect(app.key.export({ type: "pkcs1", format: "pem" })).toBe(PEM);
    expect(ready.identity).toEqual({ names: ["Fixture Person"], emails: ["fixture@example.test"] });
    expect(ready.publicScan).toEqual({ terms: ["walrus"], staleIds: ["abcdef1"] });
    expect(ready.store.reserveModelRun(REPO, 1)).toBe(true);
    expect(onDisk().runs).toEqual({ [REPO]: { "2026-12-28": 1 } });
    ready.store.close();
    expect(calls).toEqual({ fetch: 0, spawn: 0, stdin: 0 });
  });

  test("every App in the config needs its own id and key", () => {
    initStore(state);
    const two = configOf(CONFIG_TEXT.replace('"apps":{', '"apps":{"second":{"appIdRef":"op://vault/b/id","keyRef":"op://vault/b/key","botUserId":1002},'));
    expect(frameNames(two)).toContain("app-key:second");
    expect(refusalOf(frames(), io(), two)).toContain("app-id:second");
    const ready = preflight(two, frames({ "app-id:second": "89", "app-key:second": PEM }), state, io());
    ready.store.close();
    expect([ready.keys.get("reviewer")!.appId, ready.keys.get("second")!.appId]).toEqual(["1234567", "89"]);
  });

  // What the operator's script sends, with the line break op read adds after a key that ends in one.
  test.each(["\n", "\r\n"])("takes the frames as a script writes them, with %j line endings", (nl) => {
    initStore(state);
    const raw = Object.entries(SECRETS).map(([name, content]) => `HUB-FRAME ${name}\n${content}\nHUB-FRAME-END ${name}\n`).join("").replaceAll("\n", nl);
    const parsed = parseSecretFrames(raw, frameNames(CONFIG));
    if (!parsed.ok) throw new Error(parsed.reason);
    const ready = preflight(CONFIG, parsed.frames, state, io());
    ready.store.close();
    expect(ready.keys.get("reviewer")!.appId).toBe("1234567");
  });

  const throwing = (text: string) => () => {
    throw new Error(`${text} at X:/somewhere/zebra`);
  };
  test.each<[string, string, () => ReadonlyMap<string, string>, Partial<HubIo>]>([
    ["tool checkout off pin", "harness.pin", frames, { toolState: () => ({ revision: "d".repeat(40), dirty: false }) }],
    ["dirty checkout", "uncommitted", frames, { toolState: () => ({ revision: PIN, dirty: true }) }],
    ["a checkout that cannot be read", "checkout", frames, { toolState: throwing("git") }],
    ["missing harness standard", "harness standards", frames, { harnessStandards: throwing("standard") }],
    ["CLI version mismatch", "version 9.9.9", frames, { checkCli: () => "the claude CLI is version 9.9.9" }],
    ["malformed PEM", "app-key:reviewer", () => frames({ "app-key:reviewer": PEM.slice(0, 200) }), {}],
    ["a key that is not RSA", "app-key:reviewer", () => frames({ "app-key:reviewer": EC_PEM }), {}],
    ["App id with letters", "app-id:reviewer", () => frames({ "app-id:reviewer": "Iv1.zebra" }), {}],
    ["App id of 13 digits", "app-id:reviewer", () => frames({ "app-id:reviewer": "1".repeat(13) }), {}],
    ["App id with a line break", "app-id:reviewer", () => frames({ "app-id:reviewer": "1234567\n" }), {}],
    ["App id and key swapped", "app-id:reviewer", () => frames({ "app-id:reviewer": PEM, "app-key:reviewer": "1234567" }), {}],
    ["identity frame without names", "identity", () => frames({ identity: '{"emails":["fixture@example.test"]}' }), {}],
    ["identity frame that is not JSON", "identity", () => frames({ identity: "zebra" }), {}],
    ["public-scan frame with no terms", "public-scan", () => frames({ "public-scan": '{"terms":[],"staleIds":[]}' }), {}],
    ["missing key frame", "app-key:reviewer", () => without("app-key:reviewer"), {}],
    ["missing identity frame", "identity", () => without("identity"), {}],
    ["missing public-scan frame", "public-scan", () => without("public-scan"), {}],
  ])("refuses on %s with no GitHub call, and leaves the store free", (_name, says, given, overrides) => {
    initStore(state);
    const message = refusalOf(given(), io(overrides));
    expect(message).toContain(says);
    for (const secret of ["zebra", "walrus", "Fixture", "fixture@", "1234567", "BEGIN", PIN, "somewhere", ...PEM.split("\n").slice(1, 4)]) {
      expect(message).not.toContain(secret);
    }
    expect(calls).toEqual({ fetch: 0, spawn: 0, stdin: 0 });
    expect(readdirSync(state)).toEqual([STORE_FILE]);
  });

  test("refuses on store missing with no GitHub call, and makes none", () => {
    expect(refusalOf(frames(), io())).toContain("hub store");
    expect(calls.fetch).toBe(0);
    expect(readdirSync(state)).toEqual([]);
  });

  test("refuses while another run holds the store, and leaves that run's lock", () => {
    initStore(state);
    writeFileSync(join(state, LOCK_FILE), "");
    expect(refusalOf(frames(), io())).toContain("locked");
    expect(existsSync(join(state, LOCK_FILE))).toBe(true);
  });
});

describe("refs", () => {
  test("prints one name and reference per line and reads no stdin", async () => {
    const { code, out, err } = await run(["refs", "--config", writeConfig()]);
    expect([code, err]).toEqual([0, ""]);
    expect(out.split("\n")).toEqual([`app-id:reviewer\t${REFS.id}`, `app-key:reviewer\t${REFS.key}`, `identity\t${REFS.identity}`, `public-scan\t${REFS.scan}`]);
    expect(calls).toEqual({ fetch: 0, spawn: 0, stdin: 0 });
  });

  test("refuses an invalid config, and names no reference, path or repository in it", async () => {
    const path = writeConfig(CONFIG_TEXT.replace('"version":1', '"version":2'));
    const { code, out, err } = await run(["refs", "--config", path]);
    expect([code, out]).toEqual([2, ""]);
    expect(err).toContain("version: must be 1");
    for (const text of ["op://", "hub-config.json", "owner/"]) expect(err).not.toContain(text);
  });
});

describe("init-store", () => {
  test("creates an empty store once, and never replaces one", async () => {
    expect((await run(["init-store", "--state", state])).code).toBe(0);
    expect(onDisk()).toEqual(storedAs());
    expect(readdirSync(state)).toEqual([STORE_FILE]);
    writeFileSync(join(state, STORE_FILE), JSON.stringify(storedAs({ runs: { [REPO]: { "2026-12-28": 3 } } })));
    const again = await run(["init-store", "--state", state]);
    expect([again.code, onDisk().runs]).toEqual([2, { [REPO]: { "2026-12-28": 3 } }]);
    expect(calls.stdin).toBe(0);
  });

  test("refuses a directory inside a checkout, and does not name it", async () => {
    mkdirSync(join(state, ".git"));
    const { code, err } = await run(["init-store", "--state", state]);
    expect([code, readdirSync(state)]).toEqual([2, [".git"]]);
    expect(err).not.toContain(state.slice(state.lastIndexOf("d-")));
  });
});

describe("clear-refusal", () => {
  const clear = (repo = REPO, head = HEAD) => run(["clear-refusal", "--state", state, "--repo", repo, "--head", head]);
  const other = `${REPO}@${"b".repeat(40)}`;
  beforeEach(() => {
    initStore(state);
    writeFileSync(
      join(state, STORE_FILE),
      JSON.stringify(storedAs({ refusals: { [`${REPO}@${HEAD}`]: "identity-hit", [other]: "public-scan-hit" }, runs: { [REPO]: { "2026-12-28": 3 } } })),
    );
  });

  test("removes that head's refusal and nothing else, and frees the store", async () => {
    const { code, out } = await clear();
    expect([code, out]).toEqual([0, "cleared: the next pass may review that head again"]);
    expect(onDisk()).toEqual(storedAs({ refusals: { [other]: "public-scan-hit" }, runs: { [REPO]: { "2026-12-28": 3 } } }));
    expect(readdirSync(state)).toEqual([STORE_FILE]);
    expect(calls).toEqual({ fetch: 0, spawn: 0, stdin: 0 });
  });

  test("says so when there is nothing to clear, and changes nothing", async () => {
    const before = onDisk();
    const { code, out } = await clear("owner/name");
    expect([code, out]).toEqual([0, "nothing to clear: no refusal is recorded for that repository and head"]);
    expect(onDisk()).toEqual(before);
  });

  test("refuses while a run holds the store", async () => {
    const held = openStore(state);
    expect((await clear()).code).toBe(2);
    held.close();
    expect(Object.keys(onDisk().refusals)).toHaveLength(2);
  });

  // A directory where the store writes its temporary file makes the write fail on every platform.
  test("frees the store when the write fails", async () => {
    mkdirSync(join(state, `${STORE_FILE}.tmp`));
    writeFileSync(join(state, `${STORE_FILE}.tmp`, "x"), "");
    expect((await clear()).code).toBe(2);
    expect(existsSync(join(state, LOCK_FILE))).toBe(false);
  });
});

describe("what every command refuses", () => {
  const commands = (): Array<[string, string[]]> => [
    ["refs", ["--config", writeConfig()]],
    ["init-store", ["--state", state]],
    ["clear-refusal", ["--state", state, "--repo", REPO, "--head", HEAD]],
    ["pass", []],
    ["pr", []],
    ["guard-config", []],
    ["enroll", []],
  ];

  test("hub commands refuse inside a checkout, or beside a file Bun loads by itself", async () => {
    const autoload = freshDir();
    writeFileSync(join(autoload, "bunfig.toml"), "");
    for (const cwd of [REPO_ROOT, join(REPO_ROOT, "tools"), autoload]) {
      for (const [command, args] of commands()) {
        const { code, out, err } = await run([command, ...args], io({ cwd: () => cwd }));
        expect([command, code, out]).toEqual([command, 2, ""]);
        expect(err).toContain("bunfig.toml");
      }
    }
    expect(readdirSync(state)).toEqual([]);
  });

  test.each(["pass", "pr", "guard-config", "enroll"])("%s refuses as not available yet, whatever its flags, and reads no stdin", async (command) => {
    for (const args of [[], ["--config", "/x", "--state", "/y", "--anything"]]) {
      const { code, out, err } = await run([command, ...args]);
      expect([code, out]).toEqual([2, ""]);
      expect(err).toBe(`refused: ${command} is not available yet`);
    }
    expect(calls).toEqual({ fetch: 0, spawn: 0, stdin: 0 });
  });

  // An operator can paste a reference, a path or a secret into the wrong place.
  test.each([
    ["no command", []],
    ["an unknown command", ["op://vault/zebra/field"]],
    ["a prototype member as the command", ["constructor"]],
    ["refs with no config", ["refs"]],
    ["refs with a relative config", ["refs", "--config", "zebra.json"]],
    ["refs with a reference as an argument", ["refs", "op://vault/zebra/field"]],
    ["refs with an unknown flag", ["refs", "--zebra", "x"]],
    ["init-store with a relative directory", ["init-store", "--state", "zebra"]],
    ["clear-refusal with no head", ["clear-refusal", "--state", TMP, "--repo", REPO]],
    ["clear-refusal with a short head", ["clear-refusal", "--state", TMP, "--repo", REPO, "--head", "abc1234"]],
    ["clear-refusal with a name that is no repository", ["clear-refusal", "--state", TMP, "--repo", "zebra", "--head", HEAD]],
  ])("%s is a usage error that repeats nothing", async (_name, argv) => {
    const { code, out, err } = await run(argv);
    expect([code, out]).toEqual([1, ""]);
    expect(err).toContain("hub.ts refs --config");
    expect(err).not.toContain("zebra");
  });

  test("an error nobody expected prints a fixed text and no stack", async () => {
    const { code, out, err } = await run(
      ["refs", "--config", writeConfig()],
      io({
        cwd: () => {
          throw new Error("zebra");
        },
      }),
    );
    expect([code, out, err]).toEqual([1, "", "error: the hub stopped on something it did not expect"]);
  });

  test("help prints the commands and exits 0", async () => {
    const { code, out } = await run(["help"]);
    expect(code).toBe(0);
    for (const [command] of commands().slice(0, 3)) expect(out).toContain(`hub.ts ${command} `);
  });
});

describe("the real effects", () => {
  // Started as a process of its own, because the lookup of claude reads the PATH a process started with.
  test("the real checkCli spawns claude --version with the allowlisted environment", () => {
    const bin = freshDir();
    const seen = join(bin, "seen.json");
    const script = join(bin, "fake.ts");
    writeFileSync(
      script,
      `import { readdirSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), names: Object.keys(process.env), entries: readdirSync(process.cwd()) }));
console.log(${JSON.stringify(`${CLAUDE_CLI_VERSION} (Claude Code)`)});\n`,
    );
    if (process.platform === "win32") writeFileSync(join(bin, "claude.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
    else {
      writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      chmodSync(join(bin, "claude"), 0o755);
    }
    const caller = join(bin, "caller.ts");
    writeFileSync(caller, `import { REAL_IO } from ${JSON.stringify(join(REPO_ROOT, "tools", "pr-review", "hub"))};\nconsole.log(JSON.stringify(REAL_IO.checkCli()));\n`);
    const secrets = { OP_SERVICE_ACCOUNT_TOKEN: "synthetic", GH_TOKEN: "synthetic" };
    const child = Bun.spawnSync([process.execPath, caller], {
      cwd: bin,
      env: { ...process.env, ...secrets, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.stdout.toString().trim()).toBe("null");
    const record = JSON.parse(readFileSync(seen, "utf8")) as { args: string[]; names: string[]; entries: string[] };
    expect([record.args, record.entries]).toEqual([["--version"], []]);
    for (const name of Object.keys(secrets)) expect(record.names).not.toContain(name);
  }, 20_000);

  // GIT_DIR in the operator's session must not decide which checkout the pin is held against.
  test("the real toolState reads the checkout the hub runs from, whatever git variables the session holds", () => {
    const caller = join(freshDir(), "caller.ts");
    writeFileSync(caller, `import { REAL_IO } from ${JSON.stringify(join(REPO_ROOT, "tools", "pr-review", "hub"))};\nconsole.log(REAL_IO.toolState().revision);\n`);
    const child = Bun.spawnSync([process.execPath, caller], { env: { ...process.env, GIT_DIR: join(TMP, "missing.git") }, stdout: "pipe", stderr: "pipe" });
    const head = Bun.spawnSync(["git", "-C", REPO_ROOT, "rev-parse", "HEAD"], { env: allowlistedEnv(process.env), stdout: "pipe" });
    expect(child.stdout.toString()).toBe(head.stdout.toString());
    expect(child.stdout.toString()).toHaveLength(41);
  }, 20_000);

  test("the real spawn hands a child its directory, environment and stdin, and brings back its output and exit code", async () => {
    const cwd = freshDir();
    const script = join(freshDir(), "child.ts");
    writeFileSync(
      script,
      "console.log(JSON.stringify([await Bun.stdin.text(), process.env.HUB_TEST_GIVEN, process.env.HUB_TEST_HELD ?? null, (await import('node:fs')).realpathSync.native(process.cwd())]));\nconsole.error('noise');\nprocess.exit(3);\n",
    );
    process.env.HUB_TEST_HELD = "synthetic";
    try {
      const env = { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", HUB_TEST_GIVEN: "given" };
      const { exitCode, stdout } = await REAL_IO.spawn([process.execPath, script], { cwd, env, stdin: "é\nend" });
      expect(exitCode).toBe(3);
      expect(JSON.parse(stdout)).toEqual(["é\nend", "given", null, realpathSync.native(cwd)]);
    } finally {
      delete process.env.HUB_TEST_HELD;
    }
  }, 20_000);

  test("run as a program it refuses inside a checkout with exit code 2 and no stack", () => {
    const child = Bun.spawnSync([process.execPath, join(REPO_ROOT, "tools", "pr-review", "hub.ts"), "pass"], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    expect([child.exitCode, child.stdout.toString()]).toEqual([2, ""]);
    expect(child.stderr.toString()).toStartWith("refused: ");
    expect(child.stderr.toString().trim().split("\n")).toHaveLength(1);
  }, 20_000);
});
