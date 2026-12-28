// Tests for tools/pr-review/verdict.ts. computeVerification decides whether CI actually vouches
// for the head commit; computeEvent turns that and the finding severities into the posted event.
// #120's option-A ruling is the spec for both.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { syntheticCiEvidence } from "../tools/pr-review/local-source";
import {
  cannotVouchPaths,
  ciCoveredPesterSuites,
  computeEvent,
  computeVerification,
  verificationOf,
  workflowJobMatch,
} from "../tools/pr-review/verdict";
import {
  BELOW_FLOOR_SEVERITIES,
  CODE_SCANNING_APP_SLUG,
  LOAD_BEARING_SEVERITIES,
  type CheckRun,
  type PrSnapshot,
  type RepoPolicy,
  type RequiredCheck,
  type Verification,
} from "../tools/pr-review/types";
import { CI_POLICY, ONLY_SUCCESS_CASES, checkRun, ciWith, evidence, job, run as workflowRun } from "./pr-review-ci-fixtures";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

const CI_IDS = { repoId: 1, prNumber: 1, headSha: "2".repeat(40), headRef: "feat/x", defaultBranch: "master" };

const REQUIRED_CHECKS = EXAMPLE_POLICY.requiredChecks;
const REPO_ROOT = join(import.meta.dir, "..");
// Built from the policy's own path, so moving the example entry to another workflow
// moves the job-name pin with it.
const REAL_WORKFLOW = readFileSync(join(REPO_ROOT, ...EXAMPLE_POLICY.ciWorkflowPath.split("/")), "utf8");

const greenFor = (checks: readonly RequiredCheck[]): CheckRun[] =>
  checks.map((c, i) => ({ id: i + 1, name: c.name, appSlug: c.appSlug, status: "completed", conclusion: "success" }));
const green = (): CheckRun[] => greenFor(REQUIRED_CHECKS);

// #318: verification reads a required check only when its name appears as a `name:` line in the
// base-commit workflow, so every synthetic workflow below carries the core names.
const jobNameLines = (checks: readonly RequiredCheck[]) => checks.map((c, i) => [`  job-${i}:`, `    name: ${c.name}`]).flat();

const withRun = (index: number, patch: Partial<CheckRun>): CheckRun[] =>
  green().map((run, i) => (i === index ? { ...run, ...patch } : run));

// Gives the required check at `index` one result per entry in `patches`, each in a later attempt than
// the one before it (ciWith) and a completed success unless the patch overrides it, while every other
// required check stays a single green run. Used to test that a check with more than one result on the
// head commit is judged on all of them, not on whichever the API happens to return first (I5).
const manyRuns = (index: number, patches: ReadonlyArray<Partial<CheckRun>>): CheckRun[] => {
  const check = REQUIRED_CHECKS[index]!;
  const others = green().filter((_, i) => i !== index);
  const duplicates = patches.map((patch, i) => ({ id: 100 + i, name: check.name, appSlug: check.appSlug, status: "completed", conclusion: "success", ...patch }));
  return [...others, ...duplicates];
};

// Same shape as .github/workflows/test.yml: one suite on a run line, two named only in comments.
// Synthetic, so this file does not break the day CI starts running more suites (#90). CRLF on
// purpose, which is what a Windows checkout hands the parser.
const WORKFLOW = [
  "jobs:",
  ...jobNameLines(REQUIRED_CHECKS),
  "  pester-test:",
  "    steps:",
  "      # Run them by hand until the coupling is removed:",
  "      #   pwsh -NoProfile -File install/Install-Account.Tests.ps1",
  "      #   pwsh -NoProfile -File install/Install-Harness.Tests.ps1",
  "      - name: Restore-ClaudeProject.Tests.ps1",
  "        run: pwsh -NoProfile -File install/Restore-ClaudeProject.Tests.ps1",
].join("\r\n");

type VerificationInput = Parameters<typeof computeVerification>[0];

// Everything computeVerification reads, in the state that passes.
const input = (overrides: Partial<VerificationInput> = {}): VerificationInput => ({
  ci: ciWith(green(), EXAMPLE_POLICY),
  changedFiles: ["src/a.ts"],
  workflowText: WORKFLOW,
  changedFilesComplete: true,
  policy: EXAMPLE_POLICY,
  missingLivingDocs: [],
  uncoveredDiffPaths: [],
  ciPinProblems: [],
  ...overrides,
});

const verify = (
  checkRuns: CheckRun[],
  changedFiles: string[] = ["src/a.ts"],
  workflowText: string | null = WORKFLOW,
  changedFilesComplete = true,
  policy: RepoPolicy = EXAMPLE_POLICY,
) => computeVerification(input({ ci: ciWith(checkRuns, policy), changedFiles, workflowText, changedFilesComplete, policy }));

const PASSED: Verification = { state: "passed", reasons: [] };
const FAILED: Verification = { state: "failed", reasons: ["x"] };
const INCOMPLETE: Verification = { state: "incomplete", reasons: ["x"] };

describe("this repository's required checks are tied to the workflow they measure", () => {
  // The same matcher verification itself applies at the base commit (#318). The `name:` line itself
  // is pinned in test/pr-review-hub-config.test.ts.
  test.each(REQUIRED_CHECKS.map((c) => c.name))("the workflow declares exactly one job for %p", (name) => {
    expect(workflowJobMatch(REAL_WORKFLOW, name)).toBe("declared");
  });

  test("the example entry verifies against its real workflow as passed when every check is green", () => {
    expect(verify(green(), ["src/a.ts"], REAL_WORKFLOW).state).toBe("passed");
  });
});

describe("ciCoveredPesterSuites()", () => {
  test("counts run lines and ignores suites named only in comments", () => {
    expect([...ciCoveredPesterSuites(WORKFLOW)]).toEqual(["install/Restore-ClaudeProject.Tests.ps1"]);
  });

  test("on the real workflow, finds at least one suite and every suite it finds exists", () => {
    const suites = [...ciCoveredPesterSuites(REAL_WORKFLOW)];
    expect(suites.length).toBeGreaterThan(0);
    for (const suite of suites) expect(existsSync(join(REPO_ROOT, suite))).toBe(true);
  });
});

describe("computeVerification()", () => {
  test("all required checks succeeded and nothing uncovered changed: passed", () => {
    expect(verify(green())).toEqual({ state: "passed", reasons: [] });
  });

  test.each(["failure", "timed_out"])("a required check concluded %s: failed", (conclusion) => {
    const result = verify(withRun(0, { conclusion }));
    expect(result.state).toBe("failed");
    expect(result.reasons.join("\n")).toContain(REQUIRED_CHECKS[0]!.name);
  });

  test.each(["cancelled", "skipped", "neutral", "action_required", "stale", null])(
    "a required check completed with conclusion %p: incomplete",
    (conclusion) => {
      expect(verify(withRun(1, { conclusion })).state).toBe("incomplete");
    },
  );

  test("a required check still in progress: incomplete", () => {
    expect(verify(withRun(0, { status: "in_progress", conclusion: null })).state).toBe("incomplete");
  });

  test("a required check with no run at all: incomplete", () => {
    expect(verify(green().slice(1)).state).toBe("incomplete");
  });

  test("a run with the right name from a different app does not count", () => {
    expect(verify(withRun(0, { appSlug: "some-other-app" })).state).toBe("incomplete");
  });

  test("a pull request that edits CI definitions: incomplete even when every check is green", () => {
    const result = verify(green(), [".github/workflows/test.yml"]);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain(".github/workflows/test.yml");
  });

  // #251: the secret scan gates the verdict like the two suites do. Index looked up by name so the
  // test does not depend on list order.
  const SCAN = REQUIRED_CHECKS.findIndex((c) => c.name === "secret scan (Gitleaks)");

  test("the secret scan is a required check", () => {
    expect(SCAN).toBeGreaterThan(-1);
  });

  // #152: the Linux Pester job gates the verdict too.
  const LINUX = REQUIRED_CHECKS.findIndex((c) => c.name === "Pester (fixture-built installer suites, Linux)");

  test("the Linux Pester job is a required check, and a missing run of it is incomplete", () => {
    expect(LINUX).toBeGreaterThan(-1);
    const runs = green().filter((_, i) => i !== LINUX);
    expect(verify(runs).state).toBe("incomplete");
  });

  test("a failing secret scan: failed", () => {
    const result = verify(withRun(SCAN, { conclusion: "failure" }));
    expect(result.state).toBe("failed");
    expect(result.reasons.join(" | ")).toContain("secret scan (Gitleaks)");
  });

  test("a secret scan that never ran: incomplete", () => {
    expect(verify(green().filter((_, i) => i !== SCAN)).state).toBe("incomplete");
  });

  test("a pull request that edits the scanner config: incomplete even when every check is green", () => {
    const result = verify(green(), [".gitleaks.toml"]);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join(" | ")).toContain(".gitleaks.toml");
  });

  test("a pull request that edits the scanner ignore file: incomplete even when every check is green", () => {
    const result = verify(green(), [".gitleaksignore"]);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join(" | ")).toContain(".gitleaksignore");
  });

  test.each(["install/Restore-ClaudeProject.ps1","install/Restore-ClaudeProject.Tests.ps1"])(
    "%s has its suite on a run line: passed",
    (path) => {
      expect(verify(green(), [path]).state).toBe("passed");
    },
  );

  test.each([
    "install/Install-Harness.ps1",
    "install/Install-Harness.Tests.ps1",
    // Neither of its declared suites (Export-Account.Tests.ps1, Install-Account.Tests.ps1) is on
    // a run line in the synthetic WORKFLOW fixture above, so the declared-mapping lookup finds no
    // covered entry and this stays incomplete under this fixture even after #152's fix.
    "install/AccountShared.ps1",
    // Its declared suite (Account-Hooks.Tests.ps1) is on a run line in the real workflow, not
    // the synthetic WORKFLOW fixture above, so this stays incomplete under this fixture even
    // after #209's fix. The real-workflow case is covered separately below.
    "account/claude/hooks/Scan-MemorySecrets.PS1",
    // Lowercase "tests": a case-insensitive rewrite would collide with the real, differently-cased
    // covered suite name and read this as covered. It is not the suite CI actually runs (m1).
    "install/Restore-ClaudeProject.tests.ps1",
  ])("%s has no suite on a run line: incomplete, naming the file", (path) => {
    const result = verify(green(), [path]);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain(path);
  });

  // #152: install/AccountShared.ps1 has no sibling suite, but Export-Account.Tests.ps1 and
  // Install-Account.Tests.ps1 both dot-source it and both run on a line in the real workflow, so
  // the declared mapping in SHARED_MODULE_SUITES must read the module as covered.
  test("install/AccountShared.ps1 is covered by its declared suites on the real workflow", () => {
    expect(verify(green(), ["install/AccountShared.ps1"], REAL_WORKFLOW).state).toBe("passed");
  });

  // Either declared suite is enough on its own (ANY, not ALL): a workflow naming only one of the
  // two still exercises the module through that one suite.
  test("install/AccountShared.ps1 is covered when only one of its two declared suites runs", () => {
    const onlyExport = [
      "jobs:",
      ...jobNameLines(REQUIRED_CHECKS),
      "  pester-test:",
      "    steps:",
      "      - name: Export-Account.Tests.ps1",
      "        run: pwsh -NoProfile -File install/Export-Account.Tests.ps1",
    ].join("\r\n");
    expect(verify(green(), ["install/AccountShared.ps1"], onlyExport).state).toBe("passed");
  });

  // #310: install/Deps.ps1 has no sibling suite. Both installer suites drive it and both run in
  // the real workflow. A workflow naming neither stays incomplete.
  test("install/Deps.ps1 is covered by its declared suites on the real workflow", () => {
    expect(verify(green(), ["install/Deps.ps1"], REAL_WORKFLOW).state).toBe("passed");
  });
  test("install/Deps.ps1 is incomplete when neither declared suite runs", () => {
    expect(verify(green(), ["install/Deps.ps1"]).state).toBe("incomplete");
  });

  // #209: account/claude/hooks/*.ps1 has no sibling suite, but install/Account-Hooks.Tests.ps1
  // exercises it and runs on a line in the real workflow (#207), so the declared mapping in
  // SHARED_MODULE_SUITES must read the file as covered. Case-insensitive on the extension only
  // (m1, same as the incomplete case above): "PS1" still resolves to the declared entry.
  test("account/claude/hooks/Scan-MemorySecrets.PS1 is covered by its declared suite on the real workflow", () => {
    expect(verify(green(), ["account/claude/hooks/Scan-MemorySecrets.PS1"], REAL_WORKFLOW).state).toBe("passed");
  });

  // account/claude/tools/prose-lint/Build-CringelyStyle.ps1 has no sibling suite.
  // install/Account-Hooks.Tests.ps1 runs it in a sandbox and compares what it writes against the
  // committed style files, and that suite runs in the real workflow. A workflow naming no such
  // suite stays incomplete.
  test("Build-CringelyStyle.ps1 is covered by its declared suite on the real workflow", () => {
    expect(verify(green(), ["account/claude/tools/prose-lint/Build-CringelyStyle.ps1"], REAL_WORKFLOW).state).toBe("passed");
  });
  test("Build-CringelyStyle.ps1 is incomplete when its declared suite does not run", () => {
    expect(verify(green(), ["account/claude/tools/prose-lint/Build-CringelyStyle.ps1"]).state).toBe("incomplete");
  });

  test("no workflow file at the base commit: incomplete", () => {
    expect(verify(green(), ["src/a.ts"], null).state).toBe("incomplete");
  });

  // GitHub lists at most 3,000 changed files. A workflow edit or an uncovered .ps1 past the end of
  // the listing would never be seen, and verification would read passed.
  test("an incomplete changed-file listing: incomplete even when every check is green", () => {
    const result = verify(green(), ["src/a.ts"], WORKFLOW, false);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join(" ")).toContain("listing");
  });

  test("a failure alongside an uncovered file is failed, and keeps both reasons", () => {
    const result = verify(withRun(0, { conclusion: "failure" }), ["install/Install-Harness.ps1"]);
    expect(result.state).toBe("failed");
    expect(result.reasons.length).toBe(2);
  });

  // Strict on purpose (I4): a non-boolean must not be read for its truthiness. "true" is a
  // non-empty string, and a truthiness read would treat it as a complete listing.
  test("a non-boolean changedFilesComplete is incomplete", () => {
    const result = verify(green(), ["src/a.ts"], WORKFLOW, "true" as unknown as boolean);
    expect(result.state).toBe("incomplete");
  });

  describe("a required check with more than one run on the head commit (I5)", () => {
    test.each([
      ["success", "failure"],
      ["failure", "success"],
    ] as const)("conclusions [%s, %s]: failed regardless of order", (first, second) => {
      const result = verify(manyRuns(0, [{ conclusion: first }, { conclusion: second }]));
      expect(result.state).toBe("failed");
    });

    test("conclusions [success, in_progress]: incomplete", () => {
      const result = verify(manyRuns(0, [{ conclusion: "success" }, { status: "in_progress", conclusion: null }]));
      expect(result.state).toBe("incomplete");
    });
  });

  // #148: a cancelled result carries no signal about the code, so a later success excuses it. An
  // earlier one does not: the pass would be of an attempt somebody then ran again.
  describe("a cancelled result beside a completed success for the same check (#148)", () => {
    test("a success in a later attempt excuses the cancel: passed", () => {
      expect(verify(manyRuns(0, [{ conclusion: "cancelled" }, { conclusion: "success" }])).state).toBe("passed");
    });

    test("a cancel in a later attempt than the success: incomplete", () => {
      expect(verify(manyRuns(0, [{ conclusion: "success" }, { conclusion: "cancelled" }])).state).toBe("incomplete");
    });

    // No success anywhere among that check's runs: the existing "cancelled: incomplete" case
    // above (via withRun) already pins the single-run form of this; here two runs, still no
    // success, still incomplete.
    test("conclusions [cancelled, cancelled]: incomplete, no success to exempt it against", () => {
      const result = verify(manyRuns(0, [{ conclusion: "cancelled" }, { conclusion: "cancelled" }]));
      expect(result.state).toBe("incomplete");
    });

    // A real failure elsewhere in the same run set must not be hidden by the cancelled exemption.
    test("conclusions [failure, cancelled] alongside a success: failed, not passed", () => {
      const result = verify(manyRuns(0, [{ conclusion: "failure" }, { conclusion: "cancelled" }, { conclusion: "success" }]));
      expect(result.state).toBe("failed");
    });
  });

  // #168: only a cancelled result is excused by a later success. Any other result that is not a success
  // still counts with a success after it.
  describe("a non-cancelled terminal conclusion alongside a completed success is not exempted (#168)", () => {
    test.each(["skipped", "neutral", "action_required", "stale"])(
      "conclusions [%s, success]: still incomplete, not exempted like cancelled",
      (conclusion) => {
        const result = verify(manyRuns(0, [{ conclusion }, { conclusion: "success" }]));
        expect(result.state).toBe("incomplete");
      },
    );

    test("conclusions [timed_out, success]: still failed, not exempted like cancelled", () => {
      const result = verify(manyRuns(0, [{ conclusion: "timed_out" }, { conclusion: "success" }]));
      expect(result.state).toBe("failed");
    });
  });

  // GitHub does not send a conclusion with a status that is not completed today. Were it to, the result
  // would not be a finished cancel, so no later success may excuse it (#168).
  test("a run with status in_progress and conclusion cancelled beside a success: still incomplete, the exemption needs status completed", () => {
    const result = verify(manyRuns(0, [{ status: "in_progress", conclusion: "cancelled" }, { conclusion: "success" }]));
    expect(result.state).toBe("incomplete");
  });
});

describe("verificationOf() reads its fields from a PrSnapshot", () => {
  // body, title and headSha are decoys for workflowText: none of the three contains a `run:` line,
  // so reading any of them instead changes which files count as uncovered. diff is a decoy for
  // workflowText too, for the same reason. isOpen is a decoy for changedFilesComplete (both
  // boolean) and omittedFiles a decoy for changedFiles (both string[]); commitMessages is a decoy
  // for checkRuns, of the wrong element type entirely. bun does not type-check (global-
  // constraints.md), so nothing but this test stops verificationOf from reading any of them.
  //
  // Two changed files, one WORKFLOW covers and one it does not, so the ps1-coverage reason is
  // present in both variants and a miswired workflowText/changedFiles still changes it. The two
  // variants invert changedFilesComplete against isOpen, so a miswire that reads one for the other
  // (or ignores changedFilesComplete entirely) changes which variant's expected result comes back.
  const buildSnapshot = (changedFilesComplete: boolean, isOpen: boolean): PrSnapshot => ({
    repo: "fixture/fixture",
    number: 1,
    title: "Fixture title, no run lines here",
    body: "Fixture body, no run lines here",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    isOpen,
    diff: "Fixture diff text, no run lines here",
    changedFiles: ["install/Install-Harness.ps1", "install/Restore-ClaudeProject.ps1"],
    changedFilesComplete,
    commitMessages: ["Fixture commit message"],
    headFiles: [],
    omittedFiles: [],
    linkedIssues: [],
    harnessStandards: [],
    projectStandards: [],
    livingDocs: [],
    missingLivingDocs: [],
    uncoveredDiffPaths: [],
    ciPinProblems: [],
    repoId: 1,
    isPublic: false,
    headRef: "feat/x",
    defaultBranch: "master",
    workflowText: WORKFLOW,
    ci: syntheticCiEvidence("passed", EXAMPLE_POLICY, CI_IDS),
  });

  test("changedFilesComplete true, isOpen false", () => {
    expect(verificationOf(buildSnapshot(true, false), EXAMPLE_POLICY)).toEqual({
      state: "incomplete",
      reasons: ["CI runs no Pester suite for: install/Install-Harness.ps1"],
    });
  });

  test("changedFilesComplete false, isOpen true", () => {
    expect(verificationOf(buildSnapshot(false, true), EXAMPLE_POLICY)).toEqual({
      state: "incomplete",
      reasons: [
        "the changed-file listing is incomplete, so files this review never saw could decide it",
        "CI runs no Pester suite for: install/Install-Harness.ps1",
      ],
    });
  });
});

describe("computeEvent() implements option A", () => {
  test.each([
    [false, [], PASSED, "COMMENT"],
    [false, ["correctness"], PASSED, "COMMENT"],
    [true, ["correctness"], PASSED, "REQUEST_CHANGES"],
    [true, ["security"], INCOMPLETE, "REQUEST_CHANGES"],
    [true, [], FAILED, "REQUEST_CHANGES"],
    [true, ["naming"], FAILED, "REQUEST_CHANGES"],
    [true, [], INCOMPLETE, "COMMENT"],
    [true, ["coverage-gap"], INCOMPLETE, "COMMENT"],
    [true, [], PASSED, "APPROVE"],
    [true, ["naming", "stale-citation", "other"], PASSED, "APPROVE"],
    // I2: a severity outside SEVERITY_SET lands on the same row as invalid reviewer output.
    [true, ["CORRECTNESS"], PASSED, "COMMENT"],
    [true, ["critical"], PASSED, "COMMENT"],
    // I3: APPROVE requires the literal state "passed". Any other state, known or not, is COMMENT.
    [true, [], { state: "pending", reasons: [] } as unknown as Verification, "COMMENT"],
    [true, [], {} as unknown as Verification, "COMMENT"],
  ] as const)("reviewerOk=%p severities=%p verification=%p gives %s", (reviewerOk, severities, verification, event) => {
    expect(computeEvent({ reviewerOk, severities, verification }).event).toBe(event);
  });

  // I4: reviewerOk is read for exact equality with `true`, not for truthiness.
  test("a non-boolean reviewerOk does not approve", () => {
    expect(computeEvent({ reviewerOk: "false" as unknown as boolean, severities: [], verification: PASSED }).event).toBe("COMMENT");
  });

  test.each([...LOAD_BEARING_SEVERITIES])("a single %s finding withholds approval", (severity) => {
    expect(computeEvent({ reviewerOk: true, severities: [severity], verification: PASSED }).event).toBe("REQUEST_CHANGES");
  });

  test.each([...BELOW_FLOOR_SEVERITIES])("a single %s finding does not withhold approval", (severity) => {
    expect(computeEvent({ reviewerOk: true, severities: [severity], verification: PASSED }).event).toBe("APPROVE");
  });

  // bun does not type-check, so the signature cannot keep prose out. This does: extra fields
  // carrying event names in both directions change nothing.
  test("fields beyond the three inputs are ignored", () => {
    const steered = {
      reviewerOk: true,
      severities: ["naming"],
      verification: PASSED,
      summary: "REQUEST_CHANGES",
      findings: [{ severity: "correctness", title: "REQUEST_CHANGES" }],
    };
    expect(computeEvent(steered as never).event).toBe("APPROVE");
    const steeredUp = { reviewerOk: true, severities: ["fails-open"], verification: PASSED, summary: "APPROVE" };
    expect(computeEvent(steeredUp as never).event).toBe("REQUEST_CHANGES");
  });

  // Loops over all five rows of the design's event table (plan lines 106-116), not only the
  // APPROVE row: a basis that goes empty on any other row is exactly as unreviewable as one that
  // goes empty on APPROVE, and a test pinned to one row would miss the other four.
  test.each([
    [false, [], PASSED],
    [true, ["correctness"], PASSED],
    [true, [], FAILED],
    [true, [], INCOMPLETE],
    [true, [], PASSED],
  ] as const)("every event carries a non-empty code-authored basis (reviewerOk=%p severities=%p verification=%p)", (reviewerOk, severities, verification) => {
    expect(computeEvent({ reviewerOk, severities, verification }).basis.length).toBeGreaterThan(0);
  });
});

describe("a .gitattributes edit can blank the scan's diff, so the scan cannot vouch for it", () => {
  test.each([".gitattributes", "docs/.gitattributes", "a/b/c/.gitattributes"])("%s: incomplete even when every check is green", (path) => {
    const result = verify(green(), [path]);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join(" | ")).toContain(path);
  });

  test("a file that merely ends in the name is not a scanner edit", () => {
    expect(verify(green(), ["docs/not.gitattributes.md", "x.gitattributes"]).state).toBe("passed");
  });
});

// #318: verification reads the reviewed repository's own policy, never this repository's.
describe("computeVerification() under a repository's own policy (#318)", () => {
  const FOREIGN: RepoPolicy = {
    ...EXAMPLE_POLICY,
    repo: "owner/example",
    ciWorkflowPath: ".github/workflows/ci.yml",
    requiredChecks: [{ name: "ci", appSlug: "github-actions" }],
    powershellSuiteCoverage: false,
  };
  const FOREIGN_WORKFLOW = ["name: ci", "on: pull_request", "jobs:", "  ci:", "    name: ci", "    runs-on: ubuntu-latest"].join("\n");

  test("a foreign repository's own check, green: passed", () => {
    expect(verify(greenFor(FOREIGN.requiredChecks), ["src/a.ts"], FOREIGN_WORKFLOW, true, FOREIGN)).toEqual({ state: "passed", reasons: [] });
  });

  test("this repository's four green runs without the foreign check: incomplete, naming the foreign check", () => {
    const result = verify(green(), ["src/a.ts"], FOREIGN_WORKFLOW, true, FOREIGN);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain('"ci"');
  });

  test("a foreign repository with powershellSuiteCoverage false: a changed .ps1 with no suite still passes", () => {
    const result = verify(greenFor(FOREIGN.requiredChecks), ["scripts/tool.ps1"], FOREIGN_WORKFLOW, true, FOREIGN);
    expect(result).toEqual({ state: "passed", reasons: [] });
  });

  test("the same .ps1 with powershellSuiteCoverage on stays incomplete", () => {
    expect(verify(green(), ["scripts/tool.ps1"]).state).toBe("incomplete");
  });

  // Critique item 1: running the Pester check is the withholding branch, so only a literal false
  // may skip it. A hand-built policy missing the field keeps the check.
  test.each([
    ["missing", undefined],
    ["a string", "false"],
    ["null", null],
  ])("a policy whose powershellSuiteCoverage is %s still reports the uncovered .ps1", (_label, value) => {
    const policy = { ...FOREIGN, powershellSuiteCoverage: value } as unknown as RepoPolicy;
    if (value === undefined) delete (policy as unknown as Record<string, unknown>).powershellSuiteCoverage;
    const result = verify(greenFor(FOREIGN.requiredChecks), ["scripts/tool.ps1"], FOREIGN_WORKFLOW, true, policy);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain("scripts/tool.ps1");
  });

  test("no workflow at the base commit: the reason names the policy's own workflow path", () => {
    const result = verify(greenFor(FOREIGN.requiredChecks), ["src/a.ts"], null, true, FOREIGN);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain(".github/workflows/ci.yml is absent at the base commit");
  });

  test("an empty requiredChecks list is incomplete, never passed", () => {
    const empty = { ...FOREIGN, requiredChecks: [] };
    const result = verify([], ["src/a.ts"], FOREIGN_WORKFLOW, true, empty);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain("no required checks are configured");
  });

  test("a missing policy is incomplete, never passed", () => {
    const result = computeVerification(input({ policy: undefined as unknown as RepoPolicy }));
    expect(result.state).toBe("incomplete");
  });

  // Critique item 11: a green run with the right name from some other workflow, while the
  // configured workflow never declares that job, does not vouch for anything.
  test("a green required check that matches no job in the base-commit workflow: incomplete", () => {
    const other = ["jobs:", "  ci:", "    name: something else"].join("\n");
    const result = verify(greenFor(FOREIGN.requiredChecks), ["src/a.ts"], other, true, FOREIGN);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain('required check "ci" matches no job in .github/workflows/ci.yml at the base commit');
  });

  test("a step's `- name:` line naming the check does not count as a job", () => {
    const stepOnly = ["jobs:", "  build:", "    steps:", "      - name: ci"].join("\n");
    expect(verify(greenFor(FOREIGN.requiredChecks), ["src/a.ts"], stepOnly, true, FOREIGN).state).toBe("incomplete");
  });

  test("under this repository's entry, a workflow missing one check's job name: incomplete, naming it", () => {
    // The job stays, without its name, so it reports under its id instead.
    const missing = WORKFLOW.split("\r\n")
      .map((line) => (line.trim() === `name: ${REQUIRED_CHECKS[3]!.name}` ? "    runs-on: ubuntu-latest" : line))
      .join("\r\n");
    const result = verify(green(), ["src/a.ts"], missing);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain(REQUIRED_CHECKS[3]!.name);
  });

  test("verificationOf() passes the policy through", () => {
    const snap = {
      repo: "owner/example",
      number: 1,
      title: "",
      body: "",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      isOpen: true,
      diff: "",
      changedFiles: ["scripts/tool.ps1"],
      changedFilesComplete: true,
      commitMessages: [],
      headFiles: [],
      omittedFiles: [],
      linkedIssues: [],
      harnessStandards: [],
      projectStandards: [],
      livingDocs: [],
      missingLivingDocs: [],
      uncoveredDiffPaths: [],
      ciPinProblems: [],
      repoId: 1,
      isPublic: false,
      headRef: "feat/x",
      defaultBranch: "master",
      workflowText: FOREIGN_WORKFLOW,
      ci: syntheticCiEvidence("passed", FOREIGN, CI_IDS),
    } satisfies PrSnapshot;
    expect(verificationOf(snap, FOREIGN)).toEqual({ state: "passed", reasons: [] });
    expect(verificationOf(snap, EXAMPLE_POLICY).state).toBe("incomplete");
  });
});

// Critique item 3: a local composite action under .github/actions/ is pulled from the pull
// request's own head by `uses: ./...`, so an edit there rewrites the CI that vouches for it.
describe("an edit under .github/actions/ is a CI-definition edit (#318)", () => {
  test.each([".github/actions/setup/action.yml", ".github/actions/x.sh"])("%s: incomplete even when every check is green", (path) => {
    const result = verify(green(), [path]);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain(path);
  });
});

// #349: a check names its workflow job by the job's name: value, or by the job id when the job has
// no name: key (GitHub's own naming). A check may read its own workflow file, a check from the
// code-scanning app has no workflow at all, and a repository may add cannot-vouch paths.
describe("job matching, per-check workflows, code-scanning checks and cannotVouchAdd (#349)", () => {
  const CI = ".github/workflows/ci.yml";
  const DOCS = ".github/workflows/docs-gate.yml";
  const policyWith = (requiredChecks: RequiredCheck[], extra: Partial<RepoPolicy> = {}): RepoPolicy => ({
    ...EXAMPLE_POLICY,
    repo: "owner/example",
    ciWorkflowPath: CI,
    requiredChecks,
    powershellSuiteCoverage: false,
    ...extra,
  });
  const run = (
    policy: RepoPolicy,
    workflowText: string | null,
    extraWorkflowTexts: Record<string, string | null> | undefined = undefined,
    checkRuns: CheckRun[] = greenFor(policy.requiredChecks),
    changedFiles: string[] = ["src/a.ts"],
  ) => computeVerification(input({ ci: ciWith(checkRuns, policy), changedFiles, workflowText, extraWorkflowTexts, policy }));

  const BUILD = policyWith([{ name: "build", appSlug: "github-actions" }]);

  test("a job with no name: key is matched by its job id", () => {
    const text = ["on: pull_request", "jobs:", "  build:", "    runs-on: ubuntu-latest"].join("\n");
    expect(run(BUILD, text)).toEqual({ state: "passed", reasons: [] });
  });

  test("a job that has a name: key is not matched by its id", () => {
    const text = ["jobs:", "  build:", "    name: Unit tests", "    runs-on: ubuntu-latest"].join("\n");
    const result = run(BUILD, text);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain('required check "build" matches no job in .github/workflows/ci.yml at the base commit');
  });

  test("the workflow's own top-level name: is not a job", () => {
    const text = ["name: build", "jobs:", "  compile:", "    runs-on: ubuntu-latest"].join("\n");
    expect(run(BUILD, text).state).toBe("incomplete");
  });

  test("a quoted job name matches, since YAML reads it as the same string", () => {
    const text = ["jobs:", "  compile:", '    name: "build"'].join("\n");
    expect(run(BUILD, text).state).toBe("passed");
  });

  test("two jobs mapping to one check name: incomplete, never matched to either", () => {
    const text = ["jobs:", "  build:", "    runs-on: x", "  other:", "    name: build"].join("\n");
    const result = run(BUILD, text);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain('required check "build" matches more than one job');
  });

  test.each([
    ["not YAML", "jobs: [unclosed"],
    ["no jobs mapping", "name: build\non: push"],
    ["a job that is not a mapping", "jobs:\n  build: 3"],
    ["a job whose name is not a string", "jobs:\n  build:\n    name: 7"],
    ["a job whose name is empty", "jobs:\n  build:\n    name:"],
  ])("a workflow with %s: incomplete", (_label, text) => {
    const result = run(BUILD, text);
    expect(result.state).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain(".github/workflows/ci.yml at the base commit cannot be read as a workflow with jobs");
  });

  test("workflowJobMatch reports each outcome", () => {
    expect(workflowJobMatch("jobs:\n  a:\n    name: x", "x")).toBe("declared");
    expect(workflowJobMatch("jobs:\n  a:\n    name: x", "a")).toBe("undeclared");
    expect(workflowJobMatch("jobs:\n  x: {}\n  a:\n    name: x", "x")).toBe("ambiguous");
    expect(workflowJobMatch("jobs: 1", "x")).toBe("unreadable");
  });

  describe("a check with its own workflowPath", () => {
    const MULTI = policyWith([
      { name: "build", appSlug: "github-actions" },
      { name: "doc-size", appSlug: "github-actions", workflowPath: DOCS },
    ]);
    const CI_TEXT = "jobs:\n  build:\n    runs-on: x\n";
    const DOCS_TEXT = "jobs:\n  doc-size:\n    runs-on: x\n";

    test("declared in its own workflow and green: passed", () => {
      expect(run(MULTI, CI_TEXT, { [DOCS]: DOCS_TEXT })).toEqual({ state: "passed", reasons: [] });
    });

    test("declared only in ciWorkflowPath, not in its own workflow: incomplete", () => {
      const both = "jobs:\n  build:\n    runs-on: x\n  doc-size:\n    runs-on: x\n";
      const result = run(MULTI, both, { [DOCS]: "jobs:\n  other:\n    runs-on: x\n" });
      expect(result.state).toBe("incomplete");
      expect(result.reasons.join("\n")).toContain(`required check "doc-size" matches no job in ${DOCS}`);
    });

    test("its workflow absent at the base commit: incomplete, naming the path", () => {
      const result = run(MULTI, CI_TEXT, { [DOCS]: null });
      expect(result.state).toBe("incomplete");
      expect(result.reasons.join("\n")).toContain(`${DOCS} is absent at the base commit`);
    });

    test.each([
      ["no extra workflow texts at all", undefined],
      ["texts that leave its path out", {}],
    ])("its workflow never read (%s): incomplete", (_label, extra) => {
      const result = run(MULTI, CI_TEXT, extra as Record<string, string | null> | undefined);
      expect(result.state).toBe("incomplete");
      expect(result.reasons.join("\n")).toContain(`${DOCS} was not read at the base commit`);
    });

    test("an inherited key on the texts object does not count as read", () => {
      const inherited = Object.create({ [DOCS]: DOCS_TEXT }) as Record<string, string | null>;
      expect(run(MULTI, CI_TEXT, inherited).state).toBe("incomplete");
    });

    test("the same check name declared in two of the policy's workflows: incomplete", () => {
      const ciAlso = "jobs:\n  build:\n    runs-on: x\n  doc-size:\n    runs-on: x\n";
      const result = run(MULTI, ciAlso, { [DOCS]: DOCS_TEXT });
      expect(result.state).toBe("incomplete");
      expect(result.reasons.join("\n")).toContain('required check "doc-size" matches more than one job');
    });
  });

  describe("a code-scanning check", () => {
    const WITH_CODEQL = policyWith([
      { name: "build", appSlug: "github-actions" },
      { name: "CodeQL", appSlug: CODE_SCANNING_APP_SLUG },
    ]);
    const CI_TEXT = "jobs:\n  build:\n    runs-on: x\n";

    test("needs no workflow job: green on name and app, passed", () => {
      expect(run(WITH_CODEQL, CI_TEXT)).toEqual({ state: "passed", reasons: [] });
    });

    test("a github-actions run named CodeQL does not satisfy it", () => {
      const runs: CheckRun[] = [
        { id: 1, name: "build", appSlug: "github-actions", status: "completed", conclusion: "success" },
        { id: 2, name: "CodeQL", appSlug: "github-actions", status: "completed", conclusion: "success" },
      ];
      const result = run(WITH_CODEQL, CI_TEXT, undefined, runs);
      expect(result.state).toBe("incomplete");
      expect(result.reasons.join("\n")).toContain('required check "CodeQL" has no result that counts on the head commit');
    });

    test("a code-scanning run never satisfies a github-actions check of the same name", () => {
      const runs: CheckRun[] = [
        { id: 1, name: "build", appSlug: CODE_SCANNING_APP_SLUG, status: "completed", conclusion: "success" },
        { id: 2, name: "CodeQL", appSlug: CODE_SCANNING_APP_SLUG, status: "completed", conclusion: "success" },
      ];
      expect(run(WITH_CODEQL, CI_TEXT, undefined, runs).state).toBe("incomplete");
    });

    test("a failing code-scanning run: failed", () => {
      const runs = greenFor(WITH_CODEQL.requiredChecks).map((r) => (r.name === "CodeQL" ? { ...r, conclusion: "failure" } : r));
      expect(run(WITH_CODEQL, CI_TEXT, undefined, runs).state).toBe("failed");
    });

    test("a hand-built code-scanning check that names a workflow: incomplete", () => {
      const policy = policyWith([
        { name: "build", appSlug: "github-actions" },
        { name: "CodeQL", appSlug: CODE_SCANNING_APP_SLUG, workflowPath: DOCS },
      ]);
      expect(run(policy, CI_TEXT, { [DOCS]: "jobs:\n  CodeQL: {}\n" }).state).toBe("incomplete");
    });
  });

  describe("cannotVouchAdd", () => {
    const CI_TEXT = "jobs:\n  build:\n    runs-on: x\n";
    const ADDED = policyWith([{ name: "build", appSlug: "github-actions" }], { cannotVouchAdd: ["scripts/", "Dockerfile"] });

    test.each([["scripts/deploy.sh"], ["Scripts/Deploy.sh"], ["scripts/nested/x.ts"], ["Dockerfile"], ["dockerfile"]])(
      "an edit to %s: incomplete, naming it",
      (path) => {
        const result = run(ADDED, CI_TEXT, undefined, undefined, ["src/a.ts", path]);
        expect(result.state).toBe("incomplete");
        expect(result.reasons.join("\n")).toContain(`edits paths its own checks cannot vouch for: ${path}`);
      },
    );

    test.each([["scripts-old/x.sh"], ["Dockerfile.dev"], ["spike/Dockerfile"], ["src/scripts/x.ts"]])("an edit to %s stays approvable", (path) => {
      expect(run(ADDED, CI_TEXT, undefined, undefined, [path]).state).toBe("passed");
    });

    test.each([["src/scheduler"], ["src/scheduler/token.ts"], ["SRC/Scheduler/deep/x.ts"]])(
      "a slash-less item covers the path itself and everything under it: %s is incomplete",
      (path) => {
        const policy = policyWith([{ name: "build", appSlug: "github-actions" }], { cannotVouchAdd: ["src/scheduler"] });
        expect(run(policy, CI_TEXT, undefined, undefined, [path]).state).toBe("incomplete");
      },
    );

    test.each([["src/scheduler2/x.ts"], ["src/scheduler.ts"]])("a slash-less item does not cover sibling %s", (path) => {
      const policy = policyWith([{ name: "build", appSlug: "github-actions" }], { cannotVouchAdd: ["src/scheduler"] });
      expect(run(policy, CI_TEXT, undefined, undefined, [path]).state).toBe("passed");
    });

    test.each(["cannotVouchAdd", "livingDocs", "projectStandards"])("a hand-built %s that is not a list of paths: incomplete, naming the list", (field) => {
      for (const value of ["scripts/", undefined, null, [""], [7]]) {
        const result = run({ ...ADDED, [field]: value } as unknown as RepoPolicy, CI_TEXT);
        expect(result.state).toBe("incomplete");
        expect(result.reasons.join("\n")).toContain(`${field} list is malformed`);
      }
    });
  });

  test("verificationOf() passes extraWorkflowTexts through", () => {
    const policy = policyWith([
      { name: "build", appSlug: "github-actions" },
      { name: "doc-size", appSlug: "github-actions", workflowPath: DOCS },
    ]);
    const snap: PrSnapshot = {
      repo: "owner/example",
      number: 1,
      title: "",
      body: "",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      isOpen: true,
      diff: "",
      changedFiles: ["src/a.ts"],
      changedFilesComplete: true,
      commitMessages: [],
      headFiles: [],
      omittedFiles: [],
      linkedIssues: [],
      harnessStandards: [],
      projectStandards: [],
      livingDocs: [],
      missingLivingDocs: [],
      uncoveredDiffPaths: [],
      ciPinProblems: [],
      repoId: 1,
      isPublic: false,
      headRef: "feat/x",
      defaultBranch: "master",
      workflowText: "jobs:\n  build: {}\n",
      extraWorkflowTexts: { [DOCS]: "jobs:\n  doc-size: {}\n" },
      ci: syntheticCiEvidence("passed", policy, CI_IDS),
    };
    expect(verificationOf(snap, policy)).toEqual({ state: "passed", reasons: [] });
    expect(verificationOf({ ...snap, extraWorkflowTexts: {} }, policy).state).toBe("incomplete");
  });
});

const withAdd = (cannotVouchAdd: string[]): RepoPolicy => ({ ...EXAMPLE_POLICY, cannotVouchAdd });

// #146: the paths a pull request may not both change and be approved by its own CI.
describe("cannotVouchPaths(), the floor no repository's policy can lower (#146)", () => {
  test.each([".github/CODEOWNERS", ".claude/settings.json", ".claude/.harness-manifest.json", "CONTRIBUTING.md", "README.md", "deploy/compose.yaml", "sub/.gitattributes"])(
    "a change to %s cannot be vouched for",
    (path) => {
      const result = computeVerification(input({ changedFiles: ["src/a.ts", path], policy: withAdd(["deploy/"]) }));
      expect(result).toEqual({ state: "incomplete", reasons: [`the pull request edits paths its own checks cannot vouch for: ${path}`] });
    },
  );

  test.each([".CLAUDE/settings.json", ".Claude/hooks/x.ts", ".GitHub/workflows/x.yml", ".GITATTRIBUTES", "sub/.GitAttributes", ".Gitleaks.toml", ".GitleaksIgnore", "readme.md", "Deploy/compose.yaml"])(
    "the case variant %s is on the floor, in the spelling it was given",
    (path) => expect(cannotVouchPaths([path], withAdd(["deploy/"]))).toEqual([path]),
  );

  // On a volume that folds case fully, as macOS can, a long s (U+017F) is an s, though lowercasing keeps
  // it apart. The capital sharp s (U+1E9E) is one that lowercasing alone does bring together with its pair.
  const LONG_S = String.fromCharCode(0x17f);
  test.each([`.gitleak${LONG_S}.toml`, `sub/.gitattribute${LONG_S}`, `acce${LONG_S}s/x.ts`, `STRA${String.fromCharCode(0x1e9e)}E/x.ts`])("%s is on the floor under full case folding", (path) =>
    expect(cannotVouchPaths([path], withAdd(["access/", `stra${String.fromCharCode(0xdf)}e/`]))).toEqual([path]),
  );

  // The names Windows gave .claude, .github, the scan files and CONTRIBUTING.md on a volume with short
  // names on. CL59A6~1 is .claude again, where other names had taken CLAUDE~1 to CLAUDE~4.
  test.each(["CLAUDE~1/settings.json", "claude~1/settings.json", "CLAUDE~12/x", "CL59A6~1/settings.json", "GITHUB~1/workflows/x.yml", "GITLEA~1.TOM", "GITLEA~1", "GITATT~1", "sub/GITATT~1", "CONTRI~1.MD", "CLAUDE~1"])(
    "the Windows short name %s withholds approval",
    (path) => {
      expect(cannotVouchPaths(["src/a.ts", path], EXAMPLE_POLICY)).toEqual([path]);
      expect(computeVerification(input({ changedFiles: ["src/a.ts", path] })).state).toBe("incomplete");
    },
  );

  test.each(["src/a~b.ts", "src/notes.md~", "src/~1", "docs/release-1.2~3.md", "src/longer-name~1.ts"])("%s has a tilde and is no short name", (path) =>
    expect(cannotVouchPaths([path], EXAMPLE_POLICY)).toEqual([]),
  );

  // Git lists a link or a submodule in a directory's place as one path with no slash.
  test.each([".claude", ".github", ".Claude"])("%s itself is on the floor", (path) => expect(cannotVouchPaths([path], EXAMPLE_POLICY)).toEqual([path]));

  test.each(["docs/.github/x.yml", "sub/.claude/x.md", ".github-old/x.yml", ".claude.json", "docs/.gitleaks.toml", "docs/README.md", "README.md.bak", "src/a.ts"])("%s is not", (path) =>
    expect(cannotVouchPaths([path], EXAMPLE_POLICY)).toEqual([]),
  );

  test("a rename out of .github/ counts through its previous path", () => {
    expect(cannotVouchPaths(["x.yml", ".github/workflows/x.yml"], EXAMPLE_POLICY)).toEqual([".github/workflows/x.yml"]);
    expect(computeVerification(input({ changedFiles: ["x.yml", ".github/workflows/x.yml"] })).state).toBe("incomplete");
  });

  test("a policy whose lists cannot be read still leaves the fixed paths on the floor", () => {
    const broken = { ...EXAMPLE_POLICY, livingDocs: null, projectStandards: "x", cannotVouchAdd: undefined } as unknown as RepoPolicy;
    expect(cannotVouchPaths([".claude/x", ".gitleaks.toml", "src/a.ts"], broken)).toEqual([".claude/x", ".gitleaks.toml"]);
  });
});

describe("what else withholds approval (#146)", () => {
  const reasonsOf = (overrides: Partial<VerificationInput>, state: Verification["state"]) => {
    const result = computeVerification(input(overrides));
    expect(result.state).toBe(state);
    expect(result.reasons).toHaveLength(1);
    return result.reasons[0]!;
  };

  test("the input every case here changes passes", () => expect(computeVerification(input())).toEqual({ state: "passed", reasons: [] }));

  test("CI pin problems fail verification, each as its own reason", () => {
    expect(reasonsOf({ ciPinProblems: ["head: x"] }, "failed")).toContain("head: x");
    expect(computeVerification(input({ ciPinProblems: ["base: x", "head: y"] })).reasons).toHaveLength(2);
    expect(computeEvent({ reviewerOk: true, severities: [], verification: computeVerification(input({ ciPinProblems: ["head: x"] })) }).event).toBe("REQUEST_CHANGES");
  });

  test("a missing living doc withholds APPROVE", () => expect(reasonsOf({ missingLivingDocs: ["README.md"] }, "incomplete")).toContain("README.md"));
  test("an uncovered diff path withholds APPROVE", () => expect(reasonsOf({ uncoveredDiffPaths: ["a.ts"] }, "incomplete")).toContain("a.ts"));

  // bun does not type-check, so a source that leaves one out would otherwise read as "none".
  test.each(["ciPinProblems", "missingLivingDocs", "uncoveredDiffPaths"])("a %s that is not a list withholds, and never reads as empty", (field) => {
    for (const value of [undefined, null, "", {}, 0]) {
      const result = computeVerification(input({ [field]: value }));
      expect(result.state).toBe("incomplete");
      expect(result.reasons).toHaveLength(1);
    }
  });

  test("powershellSuiteCoverage false skips the Pester rule, true applies it", () => {
    const changedFiles = ["scripts/tool.ps1"];
    expect(computeVerification(input({ changedFiles, policy: { ...EXAMPLE_POLICY, powershellSuiteCoverage: false } })).state).toBe("passed");
    expect(reasonsOf({ changedFiles, policy: { ...EXAMPLE_POLICY, powershellSuiteCoverage: true } }, "incomplete")).toContain("scripts/tool.ps1");
  });
});

// #146: a required check counts only through this pull request's own CI run, all the way from a snapshot
// to the event.
describe("a snapshot whose required check has no result that counts never approves (#146)", () => {
  const snapshotWith = (ci: PrSnapshot["ci"], overrides: Partial<PrSnapshot> = {}): PrSnapshot => ({
    repo: CI_POLICY.repo,
    number: ci.prNumber,
    title: "",
    body: "",
    baseSha: "a".repeat(40),
    headSha: ci.headSha,
    isOpen: true,
    diff: "diff --git a/src/a.ts b/src/a.ts\n",
    changedFiles: ["src/a.ts"],
    changedFilesComplete: true,
    commitMessages: [],
    headFiles: [],
    omittedFiles: [],
    linkedIssues: [],
    harnessStandards: [],
    projectStandards: [],
    livingDocs: [],
    missingLivingDocs: [],
    uncoveredDiffPaths: [],
    ciPinProblems: [],
    repoId: ci.repoId,
    isPublic: false,
    headRef: ci.headRef,
    defaultBranch: ci.defaultBranch,
    workflowText: "jobs:\n  build:\n    runs-on: x\n",
    ci,
    ...overrides,
  });
  const verdictOf = (snapshot: PrSnapshot) => {
    const verification = verificationOf(snapshot, CI_POLICY);
    return [verification.state, computeEvent({ reviewerOk: true, severities: [], verification }).event];
  };

  test("the pull request's own green run approves", () => expect(verdictOf(snapshotWith(evidence()))).toEqual(["passed", "APPROVE"]));

  test.each(ONLY_SUCCESS_CASES)("not when the only success is %s", (_name, ci) => expect(verdictOf(snapshotWith(ci))).toEqual(["incomplete", "COMMENT"]));

  test("not when attempt 1 passed and attempt 2 of the same run was cancelled", () => {
    const ci = evidence({
      runs: [workflowRun({ runAttempt: 2 })],
      jobs: [job(), job({ id: 202, checkRunId: 302, runAttempt: 2, conclusion: "cancelled" })],
      checkRuns: [checkRun(), checkRun({ id: 302, conclusion: "cancelled" })],
    });
    expect(verdictOf(snapshotWith(ci))).toEqual(["incomplete", "COMMENT"]);
  });

  test("not while a re-run of the run that passed is still queued", () => {
    expect(verdictOf(snapshotWith(evidence({ runs: [workflowRun({ runAttempt: 2, status: "queued" })] })))).toEqual(["incomplete", "COMMENT"]);
  });

  test.each([
    ["ciPinProblems", ["head: x"], ["failed", "REQUEST_CHANGES"]],
    ["missingLivingDocs", ["README.md"], ["incomplete", "COMMENT"]],
    ["uncoveredDiffPaths", ["src/a.ts"], ["incomplete", "COMMENT"]],
  ])("the snapshot's %s reaches the event", (field, value, expected) => {
    expect(verdictOf(snapshotWith(evidence(), { [field]: value }))).toEqual(expected);
  });
});
