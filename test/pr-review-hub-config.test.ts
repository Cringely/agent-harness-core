// Tests for tools/pr-review/hub-config.ts and outside-checkout.ts (#146): the one operator-held file
// that says which checks, workflow and mode review each repository. Anything it does not configure
// exactly refuses the whole file. Placeholder repositories and references only.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_HUB_CONFIG_BYTES, loadHubConfig, parseHubConfig, parseRepoEntry, resolveReviewer } from "../tools/pr-review/hub-config";
import { checkOutsideCheckout } from "../tools/pr-review/outside-checkout";
import { extraWorkflowPaths } from "../tools/pr-review/repo-policy";
import { REPO_ROOT } from "../tools/pr-review/tool-state";
import { CODE_SCANNING_APP_SLUG, MAX_DIFF_BYTES, RefusalError } from "../tools/pr-review/types";
import { EXAMPLE_PATH, EXAMPLE_POLICY, configWith, entry, exampleConfig } from "./pr-review-policy-fixture";

const TMP = mkdtempSync(join(tmpdir(), "pr-review-hub-config-"));
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

const parse = (value: unknown) => parseHubConfig(JSON.stringify(value));
const mutate = (change: (config: any) => void) => {
  const config = exampleConfig();
  change(config);
  return parse(config);
};
const reasonOf = (result: ReturnType<typeof parseHubConfig>): string => (result.ok ? "" : result.reason);
const refusalOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RefusalError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};
const checks = (...items: unknown[]) => entry({ requiredChecks: items });
const BUILD = { name: "build", appSlug: "github-actions" };

let counter = 0;
function writeConfig(content: string, dir = TMP): string {
  counter++;
  const path = join(dir, `hub-${counter}.json`);
  writeFileSync(path, content);
  return path;
}

describe("the example config", () => {
  test("parses", () => {
    expect(parse(exampleConfig()).ok).toBe(true);
  });

  // Literal pin: a change to this repository's own checks must be a deliberate edit here too.
  test("holds this repository's entry only, with its four required jobs and Pester coverage on", () => {
    const config = exampleConfig();
    expect(config.repos).toEqual([
      {
        repo: "Cringely/agent-harness-core",
        app: "reviewer",
        mode: "post",
        mergeGuard: "off",
        ciWorkflowPath: ".github/workflows/test.yml",
        requiredChecks: [
          { name: "bun test (TypeScript hook suite)", appSlug: "github-actions" },
          { name: "Pester (fixture-built installer suites)", appSlug: "github-actions" },
          { name: "Pester (fixture-built installer suites, Linux)", appSlug: "github-actions" },
          { name: "secret scan (Gitleaks)", appSlug: "github-actions" },
        ],
        powershellSuiteCoverage: true,
        cannotVouchAdd: [],
        livingDocs: ["README.md", "tools/pr-review/README.md"],
        projectStandards: ["CONTRIBUTING.md"],
        docsVerdictLine: true,
        maxDiffBytes: 600000,
        dailyModelRuns: 20,
      },
    ]);
  });

  test("carries placeholders where the operator's file carries references, an App and a pin", () => {
    const config = exampleConfig();
    expect(config.harness.pin).toBe("0".repeat(40));
    expect(config.apps).toEqual({ reviewer: { appIdRef: "op://vault/item/field", keyRef: "op://vault/item/field", botUserId: 1001 } });
    for (const key of ["modelCredentialRef", "identityRef", "publicScanRef"]) expect(config[key]).toBe("op://vault/item/field");
  });

  // Pinned on the real file rather than restated: renaming a job in test.yml without updating the
  // config turns every future review into COMMENT, and this test names the cause.
  test.each(EXAMPLE_POLICY.requiredChecks.map((check) => check.name))("the CI workflow has a name: line for %p", (name) => {
    const workflow = readFileSync(join(REPO_ROOT, ...EXAMPLE_POLICY.ciWorkflowPath.split("/")), "utf8");
    expect(workflow.split(/\r?\n/).map((line) => line.trim())).toContain(`name: ${name}`);
  });
});

describe("parseHubConfig(): accepts", () => {
  test("every value it was given, frozen", () => {
    const result = parse(exampleConfig());
    if (!result.ok) throw new Error(result.reason);
    expect(result.config).toEqual(exampleConfig());
    expect(Object.isFrozen(result.config)).toBe(true);
    expect(Object.isFrozen(result.config.apps.reviewer)).toBe(true);
    expect(Object.isFrozen(result.config.repos)).toBe(true);
    const policy = result.config.repos[0]!;
    expect(Object.isFrozen(policy)).toBe(true);
    expect(policy.requiredChecks.every((check) => Object.isFrozen(check))).toBe(true);
    for (const list of [policy.requiredChecks, policy.cannotVouchAdd, policy.livingDocs, policy.projectStandards]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
  });

  test("a leading byte-order mark and CRLF line endings", () => {
    const text = String.fromCharCode(0xfeff) + JSON.stringify(exampleConfig(), null, 2).replace(/\n/g, "\r\n");
    expect(parseHubConfig(text).ok).toBe(true);
  });

  test("only one leading byte-order mark", () => {
    expect(parseHubConfig(String.fromCharCode(0xfeff, 0xfeff) + JSON.stringify(exampleConfig())).ok).toBe(false);
  });

  test.each([
    ["pollSeconds 60", (c: any) => { c.pollSeconds = 60; }],
    ["pollSeconds 3600", (c: any) => { c.pollSeconds = 3600; }],
    ["dailyModelRuns 1", (c: any) => { c.repos[0].dailyModelRuns = 1; }],
    ["dailyModelRuns 1000", (c: any) => { c.repos[0].dailyModelRuns = 1000; }],
    ["maxDiffBytes 1", (c: any) => { c.repos[0].maxDiffBytes = 1; }],
    ["maxDiffBytes at the constant", (c: any) => { c.repos[0].maxDiffBytes = MAX_DIFF_BYTES; }],
    ["mode comment-only", (c: any) => { c.repos[0].mode = "comment-only"; }],
    ["mergeGuard on", (c: any) => { c.repos[0].mergeGuard = "on"; }],
    ["an empty livingDocs", (c: any) => { c.repos[0].livingDocs = []; }],
    ["a second repository", (c: any) => { c.repos.push(entry()); }],
  ])("%s", (_label, change) => {
    expect(reasonOf(mutate(change))).toBe("");
  });

  // #349: per-check workflows, a code-scanning check and cannot-vouch additions.
  test("per-check workflows, a code-scanning check and cannotVouchAdd", () => {
    const requiredChecks = [
      { name: "test", appSlug: "github-actions" },
      { name: "doc-size", appSlug: "github-actions", workflowPath: ".github/workflows/docs-gate.yml" },
      { name: "gitleaks", appSlug: "github-actions", workflowPath: ".github/workflows/security.yml" },
      { name: "also-ci", appSlug: "github-actions", workflowPath: ".github/workflows/ci.yml" },
      { name: "CodeQL", appSlug: "github-advanced-security" },
    ];
    const policy = parseRepoEntry(entry({ requiredChecks, cannotVouchAdd: [".githooks/", "scripts/", "Dockerfile"] }));
    expect(policy.requiredChecks).toEqual(requiredChecks);
    expect(policy.cannotVouchAdd).toEqual([".githooks/", "scripts/", "Dockerfile"]);
    expect("workflowPath" in policy.requiredChecks[0]!).toBe(false);
    expect(extraWorkflowPaths(policy)).toEqual([".github/workflows/docs-gate.yml", ".github/workflows/security.yml"]);
  });

  test("the code-scanning app slug is the one GitHub reports for a default-setup CodeQL check", () => {
    expect(CODE_SCANNING_APP_SLUG).toBe("github-advanced-security");
  });
});

// Each case names the key path its refusal must point at, so a case cannot pass on some other
// problem in the file.
const NL = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);
const TOP_CASES: Array<[string, string, (c: any) => void]> = [
  ["version 2", "version", (c) => { c.version = 2; }],
  ["a string version", "version", (c) => { c.version = "1"; }],
  ["harness not an object", "harness", (c) => { c.harness = "x"; }],
  ["a malformed harness repo", "harness.repo", (c) => { c.harness.repo = "owner"; }],
  ["a short harness pin", "harness.pin", (c) => { c.harness.pin = "abc"; }],
  ["an uppercase harness pin", "harness.pin", (c) => { c.harness.pin = "A".repeat(40); }],
  ["pollSeconds 59", "pollSeconds", (c) => { c.pollSeconds = 59; }],
  ["pollSeconds 3601", "pollSeconds", (c) => { c.pollSeconds = 3601; }],
  ["a fractional pollSeconds", "pollSeconds", (c) => { c.pollSeconds = 60.5; }],
  ["apps not an object", "apps", (c) => { c.apps = []; }],
  ["an app name with an uppercase letter", "apps", (c) => { c.apps.Reviewer = c.apps.reviewer; }],
  ["an app name over 40 characters", "apps", (c) => { c.apps["a".repeat(41)] = c.apps.reviewer; }],
  ["an app that is not an object", "apps", (c) => { c.apps.reviewer = 1; }],
  ["botUserId 0", "botUserId", (c) => { c.apps.reviewer.botUserId = 0; }],
  ["a string botUserId", "botUserId", (c) => { c.apps.reviewer.botUserId = "1001"; }],
  ["a keyRef that is not an op reference", "keyRef", (c) => { c.apps.reviewer.keyRef = "vault/item"; }],
  ["an appIdRef with no field", "appIdRef", (c) => { c.apps.reviewer.appIdRef = "op://vault/item"; }],
  ["a modelCredentialRef with a space", "modelCredentialRef", (c) => { c.modelCredentialRef = "op://vault/an item/field"; }],
  ["an identityRef with a NUL", "identityRef", (c) => { c.identityRef = `op://vault/item/f${String.fromCharCode(0)}`; }],
  ["a publicScanRef that is not a string", "publicScanRef", (c) => { c.publicScanRef = 7; }],
  ["a guardReadAccount with a space", "guardReadAccount", (c) => { c.guardReadAccount = "bad login"; }],
  ["a guardReadAccount starting with a hyphen", "guardReadAccount", (c) => { c.guardReadAccount = "-login"; }],
  ["a guardReadAccount over 39 characters", "guardReadAccount", (c) => { c.guardReadAccount = "a".repeat(40); }],
  ["empty repos", "repos", (c) => { c.repos = []; }],
  ["repos not an array", "repos", (c) => { c.repos = c.repos[0]; }],
  ["an entry that is not an object", "repos[0]", (c) => { c.repos[0] = "owner/example"; }],
  ["a malformed repo", "repos[0].repo", (c) => { c.repos[0].repo = "owner"; }],
  ["a non-string repo", "repos[0].repo", (c) => { c.repos[0].repo = 5; }],
  ["a duplicate repository", "repos[1].repo", (c) => { c.repos.push(c.repos[0]); }],
  ["a duplicate repository in another case", "repos[1].repo", (c) => { c.repos.push({ ...c.repos[0], repo: c.repos[0].repo.toUpperCase() }); }],
];

const ENTRY_CASES: Array<[string, string, Record<string, unknown>]> = [
  ["an app not in apps", "app", entry({ app: "other" })],
  ["an app name every object inherits", "app", entry({ app: "constructor" })],
  ["a non-string app", "app", entry({ app: 1 })],
  ["mode approve", "mode", entry({ mode: "approve" })],
  ["mergeGuard maybe", "mergeGuard", entry({ mergeGuard: "maybe" })],
  ["a boolean mergeGuard", "mergeGuard", entry({ mergeGuard: true })],
  ["a string powershellSuiteCoverage", "powershellSuiteCoverage", entry({ powershellSuiteCoverage: "false" })],
  ["a null docsVerdictLine", "docsVerdictLine", entry({ docsVerdictLine: null })],
  ["maxDiffBytes above the constant", "maxDiffBytes", entry({ maxDiffBytes: MAX_DIFF_BYTES + 1 })],
  ["maxDiffBytes 0", "maxDiffBytes", entry({ maxDiffBytes: 0 })],
  ["dailyModelRuns 0", "dailyModelRuns", entry({ dailyModelRuns: 0 })],
  ["dailyModelRuns 1001", "dailyModelRuns", entry({ dailyModelRuns: 1001 })],
  ["a fractional dailyModelRuns", "dailyModelRuns", entry({ dailyModelRuns: 1.5 })],
  ["an empty requiredChecks", "requiredChecks", checks()],
  ["requiredChecks not an array", "requiredChecks", entry({ requiredChecks: BUILD })],
  ["a check that is not an object", "requiredChecks[0]", checks("build")],
  ["an empty name", "requiredChecks[0].name", checks({ ...BUILD, name: "" })],
  ["a non-string name", "requiredChecks[0].name", checks({ ...BUILD, name: 1 })],
  ["a name with surrounding whitespace", "requiredChecks[0].name", checks({ ...BUILD, name: " build" })],
  ["a name with a newline", "requiredChecks[0].name", checks({ ...BUILD, name: `bu${NL}ild` })],
  ["a name over 100 characters", "requiredChecks[0].name", checks({ ...BUILD, name: "b".repeat(101) })],
  ["an empty appSlug", "requiredChecks[0].appSlug", checks({ ...BUILD, appSlug: "" })],
  ["an appSlug other than github-actions", "requiredChecks[0].appSlug", checks({ ...BUILD, appSlug: "circleci-checks" })],
  ["an uppercase appSlug", "requiredChecks[0].appSlug", checks({ ...BUILD, appSlug: "GitHub-Actions" })],
  ["a duplicate check pair", "requiredChecks[1]", checks(BUILD, BUILD)],
  ["a duplicate check pair whose workflow paths differ", "requiredChecks[1]", checks(BUILD, { ...BUILD, workflowPath: ".github/workflows/other.yml" })],
  ["a check workflowPath with a dot-dot segment", "requiredChecks[0].workflowPath", checks({ ...BUILD, workflowPath: ".github/workflows/../x.yml" })],
  ["a check workflowPath outside .github/workflows", "requiredChecks[0].workflowPath", checks({ ...BUILD, workflowPath: "ci/build.yml" })],
  ["a non-string check workflowPath", "requiredChecks[0].workflowPath", checks({ ...BUILD, workflowPath: 1 })],
  [
    "a code-scanning check that names a workflow",
    "requiredChecks[1].workflowPath",
    checks(BUILD, { name: "CodeQL", appSlug: "github-advanced-security", workflowPath: ".github/workflows/codeql.yml" }),
  ],
  ["only code-scanning checks", "requiredChecks", checks({ name: "CodeQL", appSlug: "github-advanced-security" })],
  ["an empty ciWorkflowPath", "ciWorkflowPath", entry({ ciWorkflowPath: "" })],
  ["a non-string ciWorkflowPath", "ciWorkflowPath", entry({ ciWorkflowPath: 3 })],
  ["a ciWorkflowPath outside .github/workflows", "ciWorkflowPath", entry({ ciWorkflowPath: ".circleci/config.yml" })],
  ["a cannotVouchAdd that is not an array", "cannotVouchAdd", entry({ cannotVouchAdd: "scripts/" })],
  ["a non-string cannotVouchAdd item", "cannotVouchAdd[0]", entry({ cannotVouchAdd: [3] })],
  ["an empty cannotVouchAdd item", "cannotVouchAdd[0]", entry({ cannotVouchAdd: [""] })],
  ["a cannotVouchAdd item of only a slash", "cannotVouchAdd[0]", entry({ cannotVouchAdd: ["/"] })],
  ["an absolute cannotVouchAdd prefix", "cannotVouchAdd[0]", entry({ cannotVouchAdd: ["/deploy"] })],
  ["a dot-dot cannotVouchAdd item", "cannotVouchAdd[1]", entry({ cannotVouchAdd: ["ok/", "src/../x"] })],
  ["a leading dot-dot cannotVouchAdd item", "cannotVouchAdd[0]", entry({ cannotVouchAdd: ["../x/"] })],
  ["a dot cannotVouchAdd item", "cannotVouchAdd[0]", entry({ cannotVouchAdd: ["./scripts/"] })],
  ["an empty-segment cannotVouchAdd item", "cannotVouchAdd[0]", entry({ cannotVouchAdd: ["src//x"] })],
  ["a backslash cannotVouchAdd item", "cannotVouchAdd[0]", entry({ cannotVouchAdd: [`src${BACKSLASH}x`] })],
  ["a control character in a cannotVouchAdd item", "cannotVouchAdd[0]", entry({ cannotVouchAdd: [`sr${String.fromCharCode(9)}c/`] })],
  ["a cannotVouchAdd item over 200 characters", "cannotVouchAdd[0]", entry({ cannotVouchAdd: ["a".repeat(201)] })],
  ["a living doc with a dot-dot segment", "livingDocs[0]", entry({ livingDocs: ["../x.md"] })],
  ["a living doc that is a directory", "livingDocs[0]", entry({ livingDocs: ["docs/"] })],
  ["livingDocs not an array", "livingDocs", entry({ livingDocs: "README.md" })],
  ["empty projectStandards", "projectStandards", entry({ projectStandards: [] })],
  ["a project standard that is a directory", "projectStandards[0]", entry({ projectStandards: ["rules/"] })],
];

describe("parseHubConfig(): refuses", () => {
  test.each(TOP_CASES)("%s, naming %s", (_label, at, change) => {
    const reason = reasonOf(mutate(change));
    expect(reason).toContain(at);
    expect(reason).toContain(": ");
  });

  // One invalid entry refuses the whole file, so the hub never runs on the valid part. The valid
  // sibling comes first, which also shows the refusal does not depend on entry order.
  test.each(ENTRY_CASES)("the whole file on an entry with %s, naming %s", (_label, at, bad) => {
    const raw = configWith([entry({ repo: "owner/sibling" }), bad]);
    expect(reasonOf(parseHubConfig(raw))).toStartWith(`repos[1].${at}: `);
    for (const repo of ["owner/sibling", "owner/example"]) {
      expect(() => resolveReviewer(repo, "/abs/hub.json", () => parseHubConfig(raw))).toThrow(RefusalError);
    }
    expect(parseHubConfig(configWith([entry({ repo: "owner/sibling" })])).ok).toBe(true);
  });

  // Every key is required and no other is accepted, at every level. workflowPath is the one
  // optional key, and the example does not carry it.
  const LEVELS: Array<[string, (c: any) => any]> = [
    ["the top level", (c) => c],
    ["harness", (c) => c.harness],
    ["an app", (c) => c.apps.reviewer],
    ["an entry", (c) => c.repos[0]],
    ["a check", (c) => c.repos[0].requiredChecks[0]],
  ];
  const MISSING = LEVELS.flatMap(([label, at]) => Object.keys(at(exampleConfig())).map((key) => [label, key, at] as const));
  test.each(MISSING)("%s without %s", (_label, key, at) => {
    expect(reasonOf(mutate((c) => delete at(c)[key]))).toContain(`${key}: is required`);
  });

  // An operator-authored key can itself be a private name, so a refusal names only where the
  // unsupported key sits.
  test.each(LEVELS)("an unknown key at %s, without quoting it", (_label, at) => {
    for (const key of ["privateRepoName", "acme-internal-tool", "zzz"]) {
      const reason = reasonOf(mutate((c) => { at(c)[key] = 1; }));
      expect(reason).toContain("an unsupported key");
      expect(reason).not.toContain(key);
    }
  });

  test("an app name that breaks the rule, without quoting it", () => {
    const reason = reasonOf(mutate((c) => { c.apps["Private App"] = c.apps.reviewer; }));
    expect(reason).toContain("apps");
    expect(reason).not.toContain("Private App");
  });

  test("a broken field of a named app, without quoting the app's name", () => {
    const reason = reasonOf(mutate((c) => { c.apps["secret-app"] = { ...c.apps.reviewer, botUserId: 0 }; }));
    expect(reason).toContain("botUserId");
    expect(reason).not.toContain("secret-app");
  });

  test.each([
    ["malformed JSON", "{"],
    ["an empty file", ""],
    ["a top-level array", "[]"],
    ["null", "null"],
  ])("%s", (_label, raw) => {
    expect(reasonOf(parseHubConfig(raw)).length).toBeGreaterThan(0);
  });

  test("a repeated key at the top level or inside an entry", () => {
    const raw = JSON.stringify(exampleConfig());
    const top = raw.replace('"version":1', '"version":1,"version":1');
    const nested = raw.replace('"mode":"post"', '"mode":"comment-only","mode":"post"');
    for (const text of [top, nested]) {
      expect(text).not.toBe(raw);
      expect(reasonOf(parseHubConfig(text))).toContain("repeats a key");
    }
  });

  // Deep nesting can overflow the stack in JSON.parse or in the key count. Any error must still
  // come back as an invalid-file reason, so --json prints the structured refusal.
  test("deeply nested arrays under an extra key, rather than throwing", () => {
    const depth = 200_000;
    const raw = `{"version": 1, "repos": [], "extra": ${"[".repeat(depth)}${"]".repeat(depth)}}`;
    expect(reasonOf(parseHubConfig(raw)).length).toBeGreaterThan(0);
  });

  test("without quoting a value from the file or another repository", () => {
    const raw = configWith([
      entry({ repo: "secretowner/secretrepo" }),
      checks({ name: "secret-check-name", appSlug: "secret-slug" }),
    ]);
    const reason = reasonOf(parseHubConfig(raw));
    expect(reason).toContain("repos[1].requiredChecks[0].appSlug");
    expect(reason).not.toContain("secret");
    expect(reason).not.toContain("owner/example");
    for (const [key, value] of [["mode", "secret-mode"], ["app", "secret-app"], ["livingDocs", ["/secret.md"]], ["maxDiffBytes", 987654321]] as const) {
      const quoted = reasonOf(parseHubConfig(configWith([entry({ [key]: value })])));
      expect(quoted).toStartWith(`repos[0].${key}`);
      expect(quoted).not.toContain("secret");
      expect(quoted).not.toContain("987654321");
    }
  });

  test.each([
    ["", "must not be empty"],
    ["/etc/x", "must be relative to the repository root"],
    ["a/../b", "must not contain an empty, . or .. segment"],
  ])("a cannotVouchAdd item %p with its own rule", (item, rule) => {
    expect(reasonOf(parseHubConfig(configWith([entry({ cannotVouchAdd: [item] })])))).toBe(`repos[0].cannotVouchAdd[0]: ${rule}`);
  });
});

describe("parseRepoEntry()", () => {
  test("returns the entry's policy", () => {
    expect(parseRepoEntry(entry())).toEqual(entry() as any);
  });

  test("checks the app name only when it is given the app names", () => {
    expect(parseRepoEntry(entry({ app: "elsewhere" })).app).toBe("elsewhere");
    expect(() => parseRepoEntry(entry({ app: "elsewhere" }), new Set(["reviewer"]))).toThrow(RefusalError);
    expect(() => parseRepoEntry(entry(), new Set())).toThrow(RefusalError);
  });

  test("without the app names, an app that could not be one still refuses", () => {
    expect(() => parseRepoEntry(entry({ app: "Not A Name" }))).toThrow(RefusalError);
  });

  test("throws RefusalError on an invalid entry", () => {
    for (const value of [null, [], "x", {}, entry({ mode: "x" })]) expect(() => parseRepoEntry(value)).toThrow(RefusalError);
  });
});

describe("loadHubConfig()", () => {
  const valid = () => configWith([entry()]);

  test("loads a valid file outside every checkout", () => {
    expect(loadHubConfig(writeConfig(valid())).ok).toBe(true);
  });

  test("refuses a relative path", () => {
    expect(reasonOf(loadHubConfig("hub.json"))).toContain("absolute");
  });

  test("refuses a missing file", () => {
    expect(loadHubConfig(join(TMP, "no-such-hub.json")).ok).toBe(false);
  });

  test("refuses a directory", () => {
    const dir = join(TMP, "a-directory.json");
    mkdirSync(dir);
    expect(reasonOf(loadHubConfig(dir))).toContain("not a regular file");
  });

  test(`refuses a file over ${MAX_HUB_CONFIG_BYTES} bytes, and loads one at the limit`, () => {
    expect(MAX_HUB_CONFIG_BYTES).toBe(65536);
    const text = valid();
    const atLimit = text + " ".repeat(MAX_HUB_CONFIG_BYTES - Buffer.byteLength(text, "utf8"));
    expect(loadHubConfig(writeConfig(atLimit)).ok).toBe(true);
    expect(reasonOf(loadHubConfig(writeConfig(`${atLimit} `)))).toContain("larger than");
  });

  test("refuses a symbolic link (lstat, never followed)", () => {
    const lstat = () => ({ isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false });
    expect(reasonOf(loadHubConfig(writeConfig(valid()), { lstatSync: lstat }))).toContain("symbolic link");
  });

  test("refuses a file inside the reviewer's own checkout, the example file included", () => {
    expect(reasonOf(loadHubConfig(EXAMPLE_PATH))).toContain("checkout");
  });

  // A worktree's REPO_ROOT is not the main clone, so any .git entry on any ancestor refuses, file
  // or directory.
  test.each(["directory", "file"] as const)("refuses a file anywhere under a parent checkout whose .git is a %s", (kind) => {
    const checkout = mkdtempSync(join(TMP, `checkout-${kind}-`));
    if (kind === "directory") mkdirSync(join(checkout, ".git"));
    else writeFileSync(join(checkout, ".git"), "gitdir: elsewhere\n");
    const nested = join(checkout, "deeper", "still");
    mkdirSync(nested, { recursive: true });
    expect(reasonOf(loadHubConfig(writeConfig(valid(), nested)))).toContain("checkout");
  });

  test("a refusal never carries the file's path", () => {
    const dir = mkdtempSync(join(TMP, "path-marker-"));
    const paths = [writeConfig("{", dir), join(dir, "missing.json"), writeConfig(configWith([entry({ extra: 1 })]), dir), dir];
    for (const path of paths) {
      const reason = reasonOf(loadHubConfig(path));
      expect(reason.length).toBeGreaterThan(0);
      expect(reason).not.toContain("path-marker");
      expect(reason).not.toContain(TMP);
    }
  });
});

describe("checkOutsideCheckout()", () => {
  const dirIn = (name: string) => mkdtempSync(join(TMP, `${name}-`));

  test("accepts a directory outside every checkout and returns its real path", () => {
    const dir = dirIn("plain");
    const result = checkOutsideCheckout(dir, "dir");
    expect(result.ok && result.real.toLowerCase().endsWith(dir.slice(dir.lastIndexOf("plain-")).toLowerCase())).toBe(true);
  });

  test("a directory that is itself a checkout refuses, not only one below it", () => {
    const dir = dirIn("root");
    mkdirSync(join(dir, ".git"));
    const inner = join(dir, "inner");
    mkdirSync(inner);
    for (const path of [dir, inner]) {
      const result = checkOutsideCheckout(path, "dir");
      expect(result.ok ? "" : result.reason).toContain("checkout");
    }
  });

  test("refuses the wrong kind both ways", () => {
    const dir = dirIn("kind");
    expect(checkOutsideCheckout(dir, "file").ok).toBe(false);
    expect(checkOutsideCheckout(writeConfig("{}", dir), "dir").ok).toBe(false);
  });

  test("refuses a real link to a directory", () => {
    const dir = dirIn("link");
    const target = join(dir, "target");
    mkdirSync(target);
    const link = join(dir, "link");
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    const result = checkOutsideCheckout(link, "dir");
    expect(result.ok ? "" : result.reason).toContain("symbolic link");
  });

  test("refuses when a directory above cannot be checked", () => {
    const path = writeConfig("{}");
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const result = checkOutsideCheckout(path, "file", {
      lstatSync: (asked) => {
        if (asked !== path) throw denied;
        return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false };
      },
    });
    expect(result.ok ? "" : result.reason).toContain("cannot be checked");
  });

  test("refuses when the real path cannot be resolved", () => {
    const result = checkOutsideCheckout(writeConfig("{}"), "file", {
      realpathSync: () => {
        throw new Error("no");
      },
    });
    expect(result.ok).toBe(false);
  });
});

describe("resolveReviewer()", () => {
  test("gives the entry with the bot user id of its own app", () => {
    const { reviewer } = exampleConfig().apps;
    const text = configWith([entry({ app: "other" }), entry({ repo: "owner/name" })], { apps: { reviewer, other: { ...reviewer, botUserId: 2002 } } });
    const resolved = (repo: string) => resolveReviewer(repo, "/abs/hub.json", () => parseHubConfig(text));
    expect([resolved("owner/example").policy.app, resolved("owner/example").botUserId]).toEqual(["other", 2002]);
    expect([resolved("owner/name").policy.app, resolved("owner/name").botUserId]).toEqual(["reviewer", 1001]);
  });
});

describe("resolveReviewer(): the lookup", () => {
  const loaded = (entries: unknown[]) => () => parseHubConfig(configWith(entries));

  test("a listed repository resolves to its entry", () => {
    const { policy } = resolveReviewer("owner/example", "/abs/hub.json", loaded([entry({ repo: "owner/other" }), entry()]));
    expect(policy.repo).toBe("owner/example");
    expect(policy.ciWorkflowPath).toBe(".github/workflows/ci.yml");
    expect(policy.powershellSuiteCoverage).toBe(false);
  });

  test("an unknown repository refuses, naming no check and no other repository from the file", () => {
    const message = refusalOf(() => resolveReviewer("owner/unlisted", "/abs/hub.json", loaded([entry({ repo: "owner/other" })])));
    expect(message).not.toContain("owner/other");
    expect(message).not.toContain("build");
    expect(message).not.toContain("hub.json");
  });

  // This repository has no built-in policy: a config that does not list it reviews nothing here.
  test("this repository refuses too when the file does not list it", () => {
    expect(() => resolveReviewer(EXAMPLE_POLICY.repo, "/abs/hub.json", loaded([entry()]))).toThrow(RefusalError);
  });

  test("lookup is exact: a case-only mismatch refuses", () => {
    expect(() => resolveReviewer("Owner/Example", "/abs/hub.json", loaded([entry()]))).toThrow(RefusalError);
  });

  test("an invalid file refuses, naming the key path and no other repository", () => {
    const message = refusalOf(() => resolveReviewer("owner/example", "/abs/hub.json", loaded([entry(), entry({ repo: "owner/other", mode: "x" })])));
    expect(message).toContain("repos[1].mode");
    expect(message).not.toContain("owner/other");
  });

  test("a real file on disk: listed resolves, unlisted refuses without the path", () => {
    const path = writeConfig(configWith([entry()]));
    expect(resolveReviewer("owner/example", path).policy.repo).toBe("owner/example");
    expect(refusalOf(() => resolveReviewer("owner/unlisted", path))).not.toContain(TMP);
  });
});
