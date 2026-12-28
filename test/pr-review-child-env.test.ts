// Tests for tools/pr-review/child-env.ts. The reviewer reads pull request text, so the process it
// runs in must not inherit a token from the operator's session (#146, I1 and I6 of the spec).
// test/pr-review-runner.test.ts checks what the spawned claude child actually receives.

import { describe, expect, test } from "bun:test";
import { CHILD_ENV_ALLOWLIST, CHILD_ENV_EXTRA_ALLOWED, allowlistedEnv } from "../tools/pr-review/child-env";
import { RefusalError } from "../tools/pr-review/types";

// Literal pins: a name added to either list reaches the process that reads pull request text, so
// adding one must be a deliberate edit here too.
describe("the lists", () => {
  test("CHILD_ENV_ALLOWLIST holds these names and no other", () => {
    expect([...CHILD_ENV_ALLOWLIST].sort()).toEqual(
      [
        "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
        "TEMP", "TMP", "TMPDIR",
        "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
        "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
        "LANG", "LC_ALL", "LC_CTYPE", "TERM",
        "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
        "USER", "LOGNAME", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
      ].sort(),
    );
  });

  test("CHILD_ENV_EXTRA_ALLOWED holds the two model credentials and no other name", () => {
    expect([...CHILD_ENV_EXTRA_ALLOWED].sort()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
  });
});

describe("allowlistedEnv()", () => {
  test.each([
    "OP_SERVICE_ACCOUNT_TOKEN",
    "op_service_account_token",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "OP_CONNECT_TOKEN",
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "SOME_UNKNOWN",
    // Each contains or extends a listed name, so only a whole-name match drops it.
    "PATH_TOKEN",
    "MY_HOME",
  ])("drops %s", (name) => expect(Object.keys(allowlistedEnv({ [name]: "x", PATH: "p" }))).toEqual(["PATH"]));

  // Review Focus 1: on Windows the CLI finds its login through the profile variables. identity.ts
  // finds the same account state through CLAUDE_CONFIG_DIR, HOME and USERPROFILE.
  test("keeps what the claude CLI login reads", () => {
    const keep = ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME", "PATH", "SYSTEMROOT", "TEMP", "TMP", "CLAUDE_CONFIG_DIR"];
    expect(Object.keys(allowlistedEnv(Object.fromEntries(keep.map((k) => [k, "v"])))).sort()).toEqual([...keep].sort());
  });

  test("matches names whatever their case and keeps the parent's spelling", () => {
    const parent = { Path: "p", SystemRoot: "r", "ProgramFiles(x86)": "f" };
    expect(allowlistedEnv(parent)).toEqual(parent);
  });

  // Windows reads both spellings as one variable, so passing both would leave the child's value to
  // chance. The listed spelling is the one identity.ts reads.
  test.each([
    ["listed spelling last", { claude_config_dir: "other", CLAUDE_CONFIG_DIR: "real" }],
    ["listed spelling first", { CLAUDE_CONFIG_DIR: "real", claude_config_dir: "other" }],
  ])("passes one value when two names differ only in case, %s", (_label, parent) =>
    expect(allowlistedEnv(parent)).toEqual({ CLAUDE_CONFIG_DIR: "real" }));

  test("drops undefined values and keeps empty ones", () => {
    expect(Object.entries(allowlistedEnv({ HOME: undefined, home: "h", TMP: undefined, LANG: "" })).sort()).toEqual([["LANG", ""], ["home", "h"]]);
  });

  test("ignores names the parent only inherits", () => {
    const parent: Record<string, string | undefined> = Object.create({ HOME: "inherited" });
    parent.PATH = "p";
    expect(allowlistedEnv(parent)).toEqual({ PATH: "p" });
  });

  test("extra adds a model credential name and refuses any other", () => {
    expect(allowlistedEnv({}, { CLAUDE_CODE_OAUTH_TOKEN: "t" })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "t" });
    expect(allowlistedEnv({ PATH: "p" }, { ANTHROPIC_API_KEY: "t" })).toEqual({ PATH: "p", ANTHROPIC_API_KEY: "t" });
    expect(() => allowlistedEnv({}, { GH_TOKEN: "t" })).toThrow(RefusalError);
    expect(() => allowlistedEnv({}, { CLAUDE_CODE_OAUTH_TOKEN: "t", OP_SERVICE_ACCOUNT_TOKEN: "t" })).toThrow(RefusalError);
  });
});
