// Tests for tools/publish/config.ts (#274): the local file naming the git and gh identity per
// repository owner and the reviewer per repository. Every refusal below is pinned, and every
// refusal message is checked for the value that tripped it. All identities are synthetic.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEY_COMMAND_ENV_NAMES,
  loadPublishConfig,
  ownerIdentity,
  parsePublishConfig,
  reviewerConfig,
} from "../tools/publish/config";
import { PublishRefusal } from "../tools/publish/errors";

const OWNER = { gitName: "fixture-owner", gitEmail: "fixture-owner@users.noreply.example.test", ghUser: "fixture-owner" };
const REVIEWER = {
  keyCommand: ["fixture-key-cmd", "--print"],
  keyCommandEnv: { OP_BIOMETRIC_UNLOCK_ENABLED: "false" },
  checkout: join(tmpdir(), "fixture-checkout"),
  termsFile: join(tmpdir(), "fixture-terms.json"),
};

function config(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ owners: { "fixture-owner": OWNER }, reviewers: { "fixture-owner/fixture-repo": REVIEWER }, ...overrides });
}

function refusal(raw: string): string {
  try {
    parsePublishConfig(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(PublishRefusal);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("parsePublishConfig()", () => {
  test("parses a full config and looks owners and repos up case-insensitively", () => {
    const parsed = parsePublishConfig(config());
    expect(ownerIdentity(parsed, "Fixture-Owner/fixture-repo")).toEqual(OWNER);
    expect(reviewerConfig(parsed, "FIXTURE-OWNER/Fixture-Repo")).toEqual({ ...REVIEWER, policyFile: null, stateDir: null });
  });

  test("accepts a config with no reviewers", () => {
    const parsed = parsePublishConfig(JSON.stringify({ owners: { "fixture-owner": OWNER } }));
    expect(parsed.reviewers).toEqual({});
  });

  test("refuses text that is not JSON", () => {
    expect(refusal("{ not json")).toContain("not valid JSON");
  });

  test("refuses an unknown top-level key", () => {
    expect(refusal(config({ extra: 1 }))).toContain("only owners and reviewers");
  });

  test("refuses a config with no owners", () => {
    expect(refusal(JSON.stringify({ owners: {} }))).toContain("declares no owners");
  });

  test("refuses an owner entry with an extra key", () => {
    expect(refusal(config({ owners: { "fixture-owner": { ...OWNER, token: "zzsecret9" } } }))).toContain("only gitName, gitEmail and ghUser");
  });

  test("refuses a blank gitName", () => {
    expect(refusal(config({ owners: { "fixture-owner": { ...OWNER, gitName: "  " } } }))).toContain("gitName");
  });

  test("refuses a gitEmail that is not an address, without echoing it", () => {
    const message = refusal(config({ owners: { "fixture-owner": { ...OWNER, gitEmail: "not-an-address-zz9" } } }));
    expect(message).toContain("gitEmail");
    expect(message).not.toContain("zz9");
  });

  test("refuses a ghUser carrying shell metacharacters", () => {
    expect(refusal(config({ owners: { "fixture-owner": { ...OWNER, ghUser: "a;touch x" } } }))).toContain("ghUser");
  });

  // The App's id is one of the secret frames now, so an entry from before says what to change.
  test("refuses an entry that still holds appId, naming what replaced it and not the value", () => {
    const message = refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, appId: "424242" } } }));
    expect(message).toContain("appId");
    expect(message).toContain("keyCommand");
    expect(message).toContain("stateDir");
    expect(message).not.toContain("424242");
  });

  test("refuses an empty keyCommand", () => {
    expect(refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, keyCommand: [] } } }))).toContain("keyCommand");
  });

  test("refuses a keyCommandEnv with a malformed variable name", () => {
    expect(refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, keyCommandEnv: { "bad name": "x" } } } }))).toContain(
      "keyCommandEnv",
    );
  });

  // The config file is plain text, so keyCommandEnv is an allowlist: a name nobody classified,
  // a session or passphrase variable among them, is refused rather than passed through.
  test("refuses a keyCommandEnv variable outside the permitted names, without echoing its name or value", () => {
    for (const name of [
      "OP_SERVICE_ACCOUNT_TOKEN",
      "CLIENT_SECRET",
      "API_KEY",
      "DB_PASSWORD",
      "BW_SESSION",
      "OP_SESSION_MYACCOUNT",
      "GPG_PASSPHRASE",
      "AWS_CREDENTIALS",
      "GH_PAT",
      "NPM_AUTH",
      "FIXTURE_FLAG",
    ]) {
      const message = refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, keyCommandEnv: { [name]: "zzsecret9" } } } }));
      expect(message).toContain("keyCommandEnv");
      expect(message).toContain("permitted");
      expect(message).not.toContain("zzsecret9");
      expect(message).not.toContain(name);
    }
  });

  test("accepts each permitted keyCommandEnv name", () => {
    for (const name of KEY_COMMAND_ENV_NAMES) {
      const parsed = parsePublishConfig(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, keyCommandEnv: { [name]: "false" } } } }));
      expect(parsed.reviewers["fixture-owner/fixture-repo"]!.keyCommandEnv).toEqual({ [name]: "false" });
    }
  });

  test("refuses a relative checkout path", () => {
    expect(refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, checkout: "relative/dir" } } }))).toContain("checkout");
  });

  // review-merge runs premerge before every merge, and premerge needs the personal-term list.
  test("refuses a reviewer entry with no termsFile, or a relative one", () => {
    const { termsFile: _omitted, ...withoutTerms } = REVIEWER;
    expect(refusal(config({ reviewers: { "fixture-owner/fixture-repo": withoutTerms } }))).toContain("termsFile");
    expect(refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, termsFile: "terms.json" } } }))).toContain("termsFile");
  });

  test("reads an optional absolute policyFile, and refuses a relative one", () => {
    const policyFile = join(tmpdir(), "fixture-policy.json");
    const parsed = parsePublishConfig(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, policyFile } } }));
    expect(parsed.reviewers["fixture-owner/fixture-repo"]!.policyFile).toBe(policyFile);
    expect(parsePublishConfig(config()).reviewers["fixture-owner/fixture-repo"]!.policyFile).toBeNull();
    expect(refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, policyFile: "policy.json" } } }))).toContain("policyFile");
  });

  test("reads an optional absolute stateDir, and refuses a relative one", () => {
    const stateDir = join(tmpdir(), "fixture-state");
    const parsed = parsePublishConfig(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, stateDir } } }));
    expect(parsed.reviewers["fixture-owner/fixture-repo"]!.stateDir).toBe(stateDir);
    expect(refusal(config({ reviewers: { "fixture-owner/fixture-repo": { ...REVIEWER, stateDir: "state" } } }))).toContain("stateDir");
  });

  test("refuses a reviewers key that is not owner/name", () => {
    expect(refusal(config({ reviewers: { "not-a-repo": REVIEWER } }))).toContain("owner/name");
  });
});

describe("lookups", () => {
  test("ownerIdentity refuses an owner the config does not declare", () => {
    expect(() => ownerIdentity(parsePublishConfig(config()), "someone-else/repo")).toThrow(PublishRefusal);
  });

  test("reviewerConfig refuses a repository the config does not declare", () => {
    expect(() => reviewerConfig(parsePublishConfig(config()), "fixture-owner/other-repo")).toThrow(PublishRefusal);
  });

  test("ownerIdentity refuses an owner named like an inherited property", () => {
    for (const owner of ["constructor", "__proto__", "toString"]) {
      expect(() => ownerIdentity(parsePublishConfig(config()), `${owner}/repo`)).toThrow(PublishRefusal);
    }
  });

  test("reviewerConfig refuses a repository key named like an inherited property", () => {
    for (const key of ["constructor", "__proto__", "toString"]) {
      expect(() => reviewerConfig(parsePublishConfig(config()), key)).toThrow(PublishRefusal);
    }
  });
});

describe("loadPublishConfig()", () => {
  test("refuses a missing file without naming the path it tried", () => {
    const dir = mkdtempSync(join(tmpdir(), "publish-config-"));
    dirs.push(dir);
    const path = join(dir, "config.json");
    let message = "";
    try {
      loadPublishConfig(path);
    } catch (error) {
      expect(error).toBeInstanceOf(PublishRefusal);
      message = (error as Error).message;
    }
    expect(message).toContain("no publish config");
    expect(message).not.toContain(dir);
  });

  test("reads and parses a present file", () => {
    const dir = mkdtempSync(join(tmpdir(), "publish-config-"));
    dirs.push(dir);
    const path = join(dir, "config.json");
    writeFileSync(path, config());
    expect(ownerIdentity(loadPublishConfig(path), "fixture-owner/fixture-repo").ghUser).toBe("fixture-owner");
  });
});
