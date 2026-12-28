// Tests for tools/pr-review/model-run.ts (#146), the file one phase of a review hands to the other.
// The review tests at the end drive runReview() with a recorded result, because the artifact's
// output is checked there and nowhere earlier.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticCiEvidence } from "../tools/pr-review/local-source";
import {
  ArtifactRunner,
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_REASON_CHARS,
  checkArtifactBinding,
  collectStrings,
  pinnedSource,
  readArtifactFile,
  validateModelRunArtifact,
  type ArtifactResult,
  type ModelRunArtifact,
} from "../tools/pr-review/model-run";
import { runReview, type ReviewOutcome } from "../tools/pr-review/pipeline";
import { EXPECTED_TOOLS, REVIEWER_MODEL } from "../tools/pr-review/runner";
import { RefusalError, type PrSnapshot, type RepoPolicy } from "../tools/pr-review/types";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const TOOL = "c".repeat(40);
const OTHER = "d".repeat(40);
const CLEAN_OUTPUT = { summary: "s", findings: [], observed_instructions: [] };
const OK = { ok: true, output: CLEAN_OUTPUT, model: REVIEWER_MODEL, tools: [...EXPECTED_TOOLS] };
const FAILED = { ok: false, reason: "claude exited with code 1" };

const artifact = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  repo: "owner/example",
  pr: 5,
  headSha: HEAD,
  baseSha: BASE,
  toolRevision: TOOL,
  result: OK,
  ...overrides,
});

const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(artifact()).filter(([name]) => name !== key));

function valid(overrides: Record<string, unknown> = {}): ModelRunArtifact {
  const checked = validateModelRunArtifact(artifact(overrides));
  if (!checked.ok) throw new Error(`the fixture artifact is invalid: ${checked.reason}`);
  return checked.value;
}

const snapshot = (overrides: Partial<PrSnapshot> = {}): PrSnapshot => ({
  repo: "owner/example",
  number: 5,
  title: "t",
  body: "b",
  baseSha: BASE,
  headSha: HEAD,
  isOpen: true,
  diff: "diff --git a/a.ts b/a.ts",
  changedFiles: ["a.ts"],
  changedFilesComplete: true,
  uncoveredDiffPaths: [],
  commitMessages: ["m"],
  headFiles: [],
  omittedFiles: [],
  linkedIssues: [],
  harnessStandards: [],
  projectStandards: [],
  livingDocs: [],
  missingLivingDocs: [],
  repoId: 1,
  isPublic: false,
  headRef: "feat/x",
  defaultBranch: "master",
  workflowText: "jobs:\n  build:\n    name: build\n",
  ciPinProblems: [],
  ci: syntheticCiEvidence("passed", POLICY, { repoId: 1, prNumber: 5, headSha: HEAD, headRef: "feat/x", defaultBranch: "master" }),
  ...overrides,
});

const POLICY: RepoPolicy = {
  ...EXAMPLE_POLICY,
  repo: "owner/example",
  ciWorkflowPath: ".github/workflows/ci.yml",
  requiredChecks: [{ name: "build", appSlug: "github-actions" }],
  powershellSuiteCoverage: false,
};

describe("validateModelRunArtifact()", () => {
  test.each([
    ["a finished run", OK],
    ["a failed run", FAILED],
    ["a reason at the length cap", { ok: false, reason: "x".repeat(MAX_ARTIFACT_REASON_CHARS) }],
  ])("accepts %s and hands every field back", (_name, result) => {
    const raw = artifact({ result });
    expect(validateModelRunArtifact(raw)).toEqual({ ok: true, value: raw as unknown as ModelRunArtifact });
  });

  test.each<[string, Record<string, unknown>]>([
    ["an extra top-level key", { extra: 1 }],
    ["version 2", { version: 2 }],
    ["version as text", { version: "1" }],
    ["a repo that is not owner/name", { repo: "owner" }],
    ["a repo that is not text", { repo: ["owner/example"] }],
    ["pull request 0", { pr: 0 }],
    ["a negative pull request", { pr: -1 }],
    ["a fractional pull request", { pr: 1.5 }],
    ["a pull request as text", { pr: "5" }],
    ["a short head", { headSha: "abc" }],
    ["an uppercase head", { headSha: "A".repeat(40) }],
    ["a head that is not text", { headSha: [HEAD] }],
    ["a short base", { baseSha: "abc" }],
    ["a short tool revision", { toolRevision: "abc" }],
    ["a null result", { result: null }],
    ["a result that is a list", { result: [OK] }],
    ["an extra result key", { result: { ...OK, extra: 1 } }],
    ["a finished run with no output", { result: { ok: true, model: REVIEWER_MODEL, tools: [...EXPECTED_TOOLS] } }],
    ["another model", { result: { ...OK, model: "other" } }],
    ["another tool list", { result: { ...OK, tools: [] } }],
    ["a tool beside the expected one", { result: { ...OK, tools: [...EXPECTED_TOOLS, "Bash"] } }],
    ["a tool list that is text", { result: { ...OK, tools: EXPECTED_TOOLS[0] } }],
    ["a tool list that is an object with a length", { result: { ...OK, tools: { 0: EXPECTED_TOOLS[0], length: 1 } } }],
    ["a truthy ok", { result: { ...OK, ok: 1 } }],
    ["a 501-character reason", { result: { ok: false, reason: "x".repeat(501) } }],
    ["an empty reason", { result: { ok: false, reason: "" } }],
    ["a reason that is not text", { result: { ok: false, reason: ["x"] } }],
    ["a failed run carrying the runner's diagnostic", { result: { ...FAILED, diagnostic: "stderr" } }],
    ["a failed run carrying an output", { result: { ...FAILED, output: CLEAN_OUTPUT } }],
  ])("%s fails validation", (_name, overrides) => expect(validateModelRunArtifact(artifact(overrides)).ok).toBe(false));

  test.each(Object.keys(artifact()))("a missing %s fails validation", (key) => expect(validateModelRunArtifact(without(key)).ok).toBe(false));

  test("a value that is not an object is no artifact", () => {
    for (const raw of [null, undefined, 1, "text", [], [artifact()]]) expect(validateModelRunArtifact(raw).ok).toBe(false);
  });

  // The caller's review checks it, as it checks a live run's (see the last describe block).
  test("leaves a malformed output for the review to refuse", () => {
    expect(validateModelRunArtifact(artifact({ result: { ...OK, output: { nonsense: true } } })).ok).toBe(true);
  });

  test("a reason quotes nothing it was given", () => {
    const planted = "planted-value";
    const cases = [
      { [planted]: 1 },
      { version: planted },
      { repo: planted },
      { pr: planted },
      { headSha: planted },
      { baseSha: planted },
      { toolRevision: planted },
      { result: planted },
      { result: { ...OK, [planted]: 1 } },
      { result: { ...OK, model: planted } },
      { result: { ...OK, tools: [planted] } },
      { result: { ok: planted } },
      { result: { ok: false, reason: planted.repeat(50) } },
    ];
    for (const overrides of cases) {
      const checked = validateModelRunArtifact(artifact(overrides));
      expect(checked.ok).toBe(false);
      expect(JSON.stringify(checked)).not.toContain(planted);
    }
  });
});

describe("checkArtifactBinding() and pinnedSource()", () => {
  const expected = { repo: "owner/example", pr: 5, headSha: HEAD, toolRevision: TOOL };

  test("an artifact for the expected review binds", () => expect(checkArtifactBinding(valid(), expected)).toBeNull());

  test.each<[string, Record<string, unknown>]>([
    ["repo", { repo: "owner/other" }],
    ["repo", { repo: "Owner/example" }],
    ["pr", { pr: 6 }],
    ["headSha", { headSha: OTHER }],
    ["toolRevision", { toolRevision: OTHER }],
  ])("a %s mismatch fails the binding and is not quoted", (_field, overrides) => {
    const reason = checkArtifactBinding(valid(overrides), expected);
    expect(reason).toBeString();
    expect(reason).not.toContain(String(Object.values(overrides)[0]));
  });

  const pinned = (fresh: PrSnapshot) => pinnedSource({ snapshot: async () => fresh }, { headSha: HEAD, baseSha: BASE });

  test("pinnedSource passes a snapshot whose title and body changed", async () => {
    const edited = snapshot({ title: "edited", body: "edited" });
    expect(await pinned(edited).snapshot()).toEqual(edited);
  });

  test.each([
    ["head", { headSha: OTHER }, "head-moved"],
    ["base", { baseSha: OTHER }, "base-changed"],
  ])("pinnedSource refuses a moved %s", async (_name, moved, code) => {
    const attempt = pinned(snapshot(moved)).snapshot();
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
    await expect(attempt).rejects.toMatchObject({ code });
  });

  test("pinnedSource checks every read, not only the first", async () => {
    const reads = [snapshot(), snapshot({ headSha: OTHER })];
    const source = pinnedSource({ snapshot: async () => reads.shift()! }, { headSha: HEAD, baseSha: BASE });
    await source.snapshot();
    await expect(source.snapshot()).rejects.toBeInstanceOf(RefusalError);
  });

  // PrSource is only a type and nothing here checks types, so its members are read from its text.
  test("pinnedSource has every method PrSource declares", () => {
    const types = readFileSync(join(import.meta.dir, "..", "tools", "pr-review", "types.ts"), "utf8");
    const declared = /^export interface PrSource \{\r?\n([\s\S]*?)^\}/m.exec(types)![1]!;
    const names = [...declared.matchAll(/^  (\w+)\??\s*[(:]/gm)].map((match) => match[1]!);
    expect(names).toContain("snapshot");
    expect(Object.keys(pinned(snapshot())).sort()).toEqual(names.sort());
  });

  // A field that validation, the binding and the pins all let through would be one nobody checks.
  test.each<[string, unknown]>([
    ["version", 2],
    ["repo", "owner/other"],
    ["pr", 6],
    ["headSha", OTHER],
    ["baseSha", OTHER],
    ["toolRevision", OTHER],
    ["result", { ...OK, model: "other" }],
  ])("a changed %s is refused by one of the three", async (field, value) => {
    const checked = validateModelRunArtifact(artifact({ [field]: value }));
    if (!checked.ok) return;
    if (checkArtifactBinding(checked.value, expected) !== null) return;
    await expect(pinnedSource({ snapshot: async () => snapshot() }, checked.value).snapshot()).rejects.toBeInstanceOf(RefusalError);
  });

  test("the case list above names every field", () => {
    expect(Object.keys(valid())).toEqual(["version", "repo", "pr", "headSha", "baseSha", "toolRevision", "result"]);
  });
});

describe("collectStrings()", () => {
  test("walks nested arrays and objects, keys included, in the order they are written", () => {
    expect(collectStrings({ a: ["x", { b: "y" }], c: 1 })).toEqual(["a", "x", "b", "y", "c"]);
  });

  test.each<[unknown, string[]]>([
    ["x", ["x"]],
    ["", [""]],
    [null, []],
    [undefined, []],
    [1, []],
    [true, []],
    [[], []],
  ])("%p gives %p", (value, strings) => expect(collectStrings(value)).toEqual(strings));

  test("finds a string under nesting too deep to walk by recursion", () => {
    let value: unknown = "deep";
    for (let i = 0; i < 1_000_000; i++) value = [value];
    expect(collectStrings(value)).toEqual(["deep"]);
  });

  test("handles a list far longer than a call's argument limit", () => {
    expect(collectStrings(Array(1_000_000).fill("x"))).toHaveLength(1_000_000);
  });
});

describe("readArtifactFile()", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pr-review-model-run-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const written = (content: string | Uint8Array): string => {
    const path = join(dir, "model-run.json");
    writeFileSync(path, content);
    return path;
  };

  const refusal = (path: string, lstat?: typeof lstatSync): string => {
    try {
      readArtifactFile(path, lstat);
    } catch (error) {
      expect(error).toBeInstanceOf(RefusalError);
      const { message } = error as RefusalError;
      expect(message).not.toContain(path);
      expect(message).not.toContain(dir);
      return message;
    }
    throw new Error("the file was accepted");
  };

  test.each([
    ["a finished run", OK],
    ["a failed run", FAILED],
    ["text outside ASCII", { ...OK, output: { ...CLEAN_OUTPUT, summary: "é 漢 🙂" } }],
  ])("reads %s", (_name, result) => {
    expect(readArtifactFile(written(JSON.stringify(artifact({ result }))))).toEqual(artifact({ result }) as unknown as ModelRunArtifact);
  });

  test("reads a file at the size cap and refuses one byte more", () => {
    const text = JSON.stringify(artifact());
    expect(readArtifactFile(written(text.padEnd(MAX_ARTIFACT_BYTES))).pr).toBe(5);
    expect(refusal(written(text.padEnd(MAX_ARTIFACT_BYTES + 1)))).toContain("larger than");
  });

  test("refuses a file that is not there", () => refusal(join(dir, "missing.json")));

  test("refuses a directory", () => {
    const path = join(dir, "folder");
    mkdirSync(path);
    expect(refusal(path)).toContain("regular file");
  });

  test("refuses a link", () => {
    // Making a file link on Windows needs a privilege, so there it is a junction.
    const windows = process.platform === "win32";
    const target = windows ? join(dir, "folder") : written(JSON.stringify(artifact()));
    if (windows) mkdirSync(target);
    const link = join(dir, "link.json");
    symlinkSync(target, link, windows ? "junction" : "file");
    expect(refusal(link)).toContain("regular file");
  });

  // The swap happens right after the path check has passed.
  const swapped = (swap: (path: string) => void) =>
    ((path: string) => {
      const before = lstatSync(path);
      rmSync(path);
      swap(path);
      return before;
    }) as typeof lstatSync;

  test("refuses a file swapped for a directory after the path check", () => {
    refusal(written(JSON.stringify(artifact())), swapped((path) => mkdirSync(path)));
  });

  test("refuses a file swapped for an oversized one after the path check", () => {
    const large = JSON.stringify(artifact()).padEnd(MAX_ARTIFACT_BYTES + 1);
    expect(refusal(written(JSON.stringify(artifact())), swapped((path) => writeFileSync(path, large)))).toContain("larger than");
  });

  test("refuses a byte order mark", () => {
    refusal(written(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(artifact()))])));
  });

  test("refuses bytes that are not UTF-8, which a lenient read would replace", () => {
    const marker = "MARK";
    const bytes = Buffer.from(JSON.stringify(artifact({ result: { ok: false, reason: marker } })));
    bytes[bytes.indexOf(marker)] = 0xff;
    expect(refusal(written(bytes))).toContain("UTF-8");
  });

  test.each([
    ["at the top level", (text: string) => text.replace('"pr":5', '"pr":6,"pr":5')],
    ["inside the result", (text: string) => text.replace('"model":', '"model":"other","model":')],
    ["inside the output", (text: string) => text.replace('"findings":[]', '"findings":[1],"findings":[]')],
    ["spelled with an escape", (text: string) => text.replace('"pr":5', `"${String.fromCharCode(92)}u0070r":6,"pr":5`)],
  ])("refuses a key repeated %s", (_name, repeat) => {
    const text = JSON.stringify(artifact());
    const repeated = repeat(text);
    expect(repeated).not.toBe(text);
    expect(refusal(written(repeated))).toContain("repeats a key");
  });

  test("quotes, colons and backslashes inside strings are not keys", () => {
    const backslash = String.fromCharCode(92);
    const output = { 'a "key"': 1, text: 'one quote " and then "b": 2', slash: backslash, colon: ":", [`"${backslash}`]: [":", '":'] };
    const quoted = artifact({ result: { ...OK, output } });
    expect(readArtifactFile(written(JSON.stringify(quoted)))).toEqual(quoted as any);
    expect(refusal(written(JSON.stringify(quoted).replace('"colon"', '"slash":1,"colon"')))).toContain("repeats a key");
  });

  // Longer than a pattern with a repeated group can match, which would throw the count of keys off.
  describe("with a string of 1.5 million characters", () => {
    const long = artifact({ result: { ...OK, output: { a: 1, long: "x".repeat(1_500_000) } } });

    test("reads a file that repeats no key", () => expect(readArtifactFile(written(JSON.stringify(long)))).toEqual(long as any));

    // As many repeats as there are keys after the string, so a count that stops there comes out even.
    test("refuses a repeated key", () => {
      expect(refusal(written(JSON.stringify(long).replace('"a":1', '"a":0,"a":0,"a":1')))).toContain("repeats a key");
    });
  });

  test.each([
    ["lists", "[", "]"],
    ["objects", '{"a":', "}"],
  ])("refuses very deep nesting of %s", (_name, open, close) => {
    const depth = 200_000;
    const nested = open.repeat(depth) + "1" + close.repeat(depth);
    refusal(written(JSON.stringify(artifact({ result: { ...OK, output: "NESTED" } })).replace('"NESTED"', nested)));
  });

  test("refuses text that is not JSON, and an empty file", () => {
    refusal(written(""));
    expect(refusal(written("planted-value"))).not.toContain("planted-value");
  });

  test("refuses an artifact that fails validation", () => {
    refusal(written(JSON.stringify(artifact({ extra: 1 }))));
  });
});

describe("a recorded result in runReview()", () => {
  test("ArtifactRunner returns the recorded result whatever the prompt", async () => {
    const { result } = valid();
    const runner = new ArtifactRunner(result);
    expect(await runner.run({ systemPrompt: "a", userPrompt: "b" })).toEqual(result);
    expect(await runner.run({ systemPrompt: "", userPrompt: "" })).toEqual(result);
  });

  const review = (result: ArtifactResult): Promise<ReviewOutcome> =>
    runReview(
      {
        source: pinnedSource({ snapshot: async () => snapshot() }, { headSha: HEAD, baseSha: BASE }),
        runner: new ArtifactRunner(result),
        poster: { currentHeadSha: async () => HEAD, appReviewExistsOnHead: async () => false, postReview: async () => ({ id: 1, htmlUrl: "https://example.test/review/1" }) },
        identity: { names: ["Fixture Person"], emails: ["fixture@example.test"], username: "fixtureuser", hostname: "fixture-host" },
        accountEmail: true,
        toolRevision: TOOL,
        toolDirty: false,
        policy: POLICY,
        publicScan: null,
        botUserId: 1001,
      },
      { commentOnly: false },
    );

  // The control for the tests below: the same review approves when the output is well formed.
  test("a clean output approves", async () => {
    const outcome = await review(valid().result);
    expect([outcome.status, outcome.event]).toEqual(["posted", "APPROVE"]);
  });

  test.each<[string, unknown]>([
    ["null", null],
    ["text", "APPROVE"],
    ["an empty object", {}],
    ["an extra key", { ...CLEAN_OUTPUT, event: "APPROVE" }],
    ["findings that are not a list", { ...CLEAN_OUTPUT, findings: {} }],
    ["an unknown severity", { ...CLEAN_OUTPUT, findings: [{ severity: "none", confidence: "high", path: "a.ts", title: "t", detail: "d" }] }],
  ])("a malformed output (%s) in a valid artifact is an invalid review and never an approval", async (_name, output) => {
    const outcome = await review(valid({ result: { ...OK, output } }).result);
    expect([outcome.event, outcome.computedEvent, outcome.reviewerOk]).toEqual(["COMMENT", "COMMENT", false]);
    expect(outcome.reviewerFailure).toContain("failed validation");
  });

  test("a failed run comments with its recorded reason", async () => {
    const outcome = await review(valid({ result: FAILED }).result);
    expect([outcome.event, outcome.reviewerOk]).toEqual(["COMMENT", false]);
    expect(outcome.body).toContain(FAILED.reason);
  });
});
