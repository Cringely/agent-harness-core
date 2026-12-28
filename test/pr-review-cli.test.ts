// Tests for tools/pr-review/cli.ts: argument parsing, the snapshot summary, exit codes, the
// cwd-inside-repo refusal, and the print-boundary checks (identity scan, control-character
// stripping). The CLI is thin wiring; the behaviour of the modules it calls is covered by their own
// tests. Nothing here reads a real key, calls real GitHub, or runs the reviewer: the two tests that
// call main() itself only exercise its two refusal paths, both of which return before a
// GitHubClient is ever constructed.

import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_REPO,
  UsageError,
  cwdHasAutoloadFile,
  exitCodeFor,
  isCwdInsideRepo,
  main,
  parseCliArgs,
  reportOutcome,
  reportRefusal,
  stripControlChars,
  summarizeSnapshot,
} from "../tools/pr-review/cli";
import { resolveReviewer } from "../tools/pr-review/hub-config";
import { syntheticCiEvidence } from "../tools/pr-review/local-source";
import type { ReviewOutcome } from "../tools/pr-review/pipeline";
import { loadHarnessStandards } from "../tools/pr-review/standards";
import { REPO_ROOT } from "../tools/pr-review/tool-state";
import { RefusalError, type PrSnapshot, type PrSource, type ReviewPoster, type ReviewerRunner } from "../tools/pr-review/types";
import { EXAMPLE_POLICY, configWith, entry } from "./pr-review-policy-fixture";

const NO_ENV = {};
const FIXTURE_IDENTITY = { names: [], emails: [], username: "fixture-user", hostname: "fixture-host" };

// A real, empty, existing directory: cwdHasAutoloadFile refuses (fail closed) on a cwd it cannot
// list, so the fictional path strings this file used before the R11-1 fix ("/neutral/scratch/dir",
// never created on disk) now read as unsafe rather than neutral. Removed in afterAll.
const NEUTRAL_DIR = mkdtempSync(join(tmpdir(), "pr-review-neutral-"));
afterAll(() => {
  rmSync(NEUTRAL_DIR, { recursive: true, force: true });
});

// #146: review and snapshot need --repo and --config. HUB_ARGS names a real, valid hub config whose
// entry covers the repository fixtureSnapshot() is in.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), "pr-review-cli-config-"));
afterAll(() => {
  rmSync(CONFIG_DIR, { recursive: true, force: true });
});
function writeHubConfig(name: string, repos: unknown[]): string {
  const path = join(CONFIG_DIR, name);
  writeFileSync(path, configWith(repos));
  return path;
}
const HUB_CONFIG = writeHubConfig("hub.json", [entry({ repo: "owner/name" })]);
const HUB_ARGS = ["--repo", "owner/name", "--config", HUB_CONFIG];

describe("parseCliArgs(): review", () => {
  test("parses a posting run", () => {
    expect(parseCliArgs(["review", "--pr", "132", "--app-id", "123456", "--key-stdin", "--post", "--json", ...HUB_ARGS], NO_ENV)).toEqual({
      command: "review",
      repo: "owner/name",
      pr: 132,
      appId: "123456",
      post: true,
      commentOnly: false,
      json: true,
      expectHead: null,
      configPath: HUB_CONFIG,
      termsPath: null,
    });
  });

  // premerge's default, and the origin tools/publish holds the reviewer's checkout to.
  test("DEFAULT_REPO is this repository", () => {
    expect(DEFAULT_REPO).toBe("Cringely/agent-harness-core");
  });

  // #155
  test("parses --expect-head", () => {
    const sha = "a".repeat(40);
    expect(parseCliArgs(["review", "--pr", "132", "--app-id", "123456", "--key-stdin", "--expect-head", sha, ...HUB_ARGS], NO_ENV)).toMatchObject({
      expectHead: sha,
    });
  });

  // #146
  test("parses --terms", () => {
    const terms = join(CONFIG_DIR, "terms.json");
    expect(parseCliArgs(["review", "--pr", "132", "--app-id", "1", "--key-stdin", "--terms", terms, ...HUB_ARGS], NO_ENV)).toMatchObject({ termsPath: terms });
  });

  test("takes the App id from the environment when the flag is absent", () => {
    expect(parseCliArgs(["review", "--pr", "7", "--key-stdin", ...HUB_ARGS], { PR_REVIEW_APP_ID: "654321" })).toMatchObject({ appId: "654321", post: false });
  });

  // The operator ruled on 2026-09-11 that the key reaches the tool only on stdin, so there is no key
  // file option to accept, and a run without --key-stdin is refused rather than left to wait on a
  // terminal.
  test.each([
    [["review", "--app-id", "1", "--key-stdin", ...HUB_ARGS]],
    [["review", "--pr", "0", "--app-id", "1", "--key-stdin", ...HUB_ARGS]],
    [["review", "--pr", "seven", "--app-id", "1", "--key-stdin", ...HUB_ARGS]],
    [["review", "--pr", "7", "--key-stdin", ...HUB_ARGS]],
    [["review", "--pr", "7", "--app-id", "1", ...HUB_ARGS]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--key-file", "/abs/app.pem", ...HUB_ARGS]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--comment-only", ...HUB_ARGS]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--expect-head", "not-a-sha", ...HUB_ARGS]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--expect-head", "A".repeat(40), ...HUB_ARGS]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--expect-head", "a".repeat(39), ...HUB_ARGS]],
    // #146: a missing, relative or empty --config, and a missing --repo (an operator who forgot it
    // must not get some default repository's pull request of the same number reviewed).
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--repo", "owner/name"]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--repo", "owner/name", "--config", "hub.json"]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--repo", "owner/name", "--config", ""]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--config", HUB_CONFIG]],
    [["snapshot", "--pr", "7", "--app-id", "1", "--key-stdin", "--repo", "owner/name"]],
    [["snapshot", "--pr", "7", "--app-id", "1", "--key-stdin", "--config", HUB_CONFIG]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin"]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--terms", "terms.json", ...HUB_ARGS]],
    [["review", "--pr", "7", "--app-id", "1", "--key-stdin", "--terms", "", ...HUB_ARGS]],
    [["no-such-command"]],
  ])("rejects %p", (argv) => {
    expect(() => parseCliArgs(argv, NO_ENV)).toThrow(UsageError);
  });

  test("no arguments means help", () => {
    expect(parseCliArgs([], NO_ENV)).toEqual({ command: "help" });
  });
});

describe("parseCliArgs(): snapshot", () => {
  test("parses, and always reports as JSON", () => {
    expect(parseCliArgs(["snapshot", "--pr", "132", "--app-id", "1", "--key-stdin", ...HUB_ARGS], NO_ENV)).toEqual({
      command: "snapshot",
      repo: "owner/name",
      pr: 132,
      appId: "1",
      post: false,
      commentOnly: false,
      json: true,
      expectHead: null,
      configPath: HUB_CONFIG,
      termsPath: null,
    });
  });

  // #155: snapshot takes --expect-head too, so a wrapper can pin and confirm a head without
  // running a review at all.
  test("parses --expect-head", () => {
    const sha = "b".repeat(40);
    expect(parseCliArgs(["snapshot", "--pr", "132", "--app-id", "1", "--key-stdin", "--expect-head", sha, ...HUB_ARGS], NO_ENV)).toMatchObject({
      expectHead: sha,
    });
  });

  test.each([
    [["snapshot", "--pr", "132", "--app-id", "1", "--key-stdin", "--post", ...HUB_ARGS]],
    [["snapshot", "--pr", "132", "--app-id", "1", "--key-stdin", "--comment-only", ...HUB_ARGS]],
    [["snapshot", "--pr", "132", "--app-id", "1", "--key-stdin", "--terms", join(CONFIG_DIR, "terms.json"), ...HUB_ARGS]],
  ])("rejects a flag only review takes %p", (argv) => {
    expect(() => parseCliArgs(argv, NO_ENV)).toThrow(UsageError);
  });
});

describe("summarizeSnapshot()", () => {
  test("reports what the reviewer would be given and the verification, without the pull request's own text", () => {
    const snapshot: PrSnapshot = {
      repo: "owner/name",
      number: 132,
      title: "TITLE-TEXT",
      body: "BODY-TEXT",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      isOpen: true,
      diff: "DIFF-TEXT",
      changedFiles: ["patterns/INDEX.md"],
      changedFilesComplete: true,
      commitMessages: ["COMMIT-TEXT"],
      headFiles: [{ path: "patterns/INDEX.md", content: "CONTENT-TEXT" }],
      omittedFiles: [],
      linkedIssues: [{ number: 127, title: "ISSUE-TITLE", body: "ISSUE-BODY" }],
      harnessStandards: [{ path: "core/claude/rules/fix-quality.md", content: "HARNESS-TEXT" }],
      projectStandards: [{ path: "CONTRIBUTING.md", content: "PROJECT-TEXT" }],
      livingDocs: [{ path: "README.md", content: "LIVING-DOC-TEXT" }],
      missingLivingDocs: ["docs/absent.md"],
      uncoveredDiffPaths: ["patterns/INDEX.md"],
      ciPinProblems: ["head: .github/workflows/test.yml: a reason"],
      repoId: 1,
      isPublic: false,
      headRef: "HEAD-REF-TEXT",
      defaultBranch: "master",
      workflowText: ["jobs:", ...EXAMPLE_POLICY.requiredChecks.flatMap((c, i) => [`  job-${i}:`, `    name: ${c.name}`])].join("\n"),
      ci: syntheticCiEvidence("passed", EXAMPLE_POLICY, { repoId: 1, prNumber: 132, headSha: "2".repeat(40), headRef: "HEAD-REF-TEXT", defaultBranch: "master" }),
    };
    const summary = summarizeSnapshot(snapshot, EXAMPLE_POLICY);
    const verified = (overrides: Partial<PrSnapshot>) => summarizeSnapshot({ ...snapshot, ...overrides }, EXAMPLE_POLICY).verification;
    expect(summary.verification).toMatchObject({ state: "failed" });
    expect(verified({ missingLivingDocs: [], uncoveredDiffPaths: [], ciPinProblems: [] })).toEqual({ state: "passed", reasons: [] });
    expect(summary.extraWorkflowsPresent).toEqual({});
    const extra = summarizeSnapshot({ ...snapshot, extraWorkflowTexts: { ".github/workflows/a.yml": "jobs: {}", ".github/workflows/b.yml": null } }, EXAMPLE_POLICY);
    expect(extra.extraWorkflowsPresent).toEqual({ ".github/workflows/a.yml": true, ".github/workflows/b.yml": false });
    expect(Object.keys(summary)).not.toContain("policyRepo");
    expect(summary.linkedIssues).toEqual([127]);
    expect(summary.changedFilesComplete).toBe(true);
    expect(summary).not.toHaveProperty("trustedContext");
    expect(summary.harnessStandards).toEqual(["core/claude/rules/fix-quality.md"]);
    expect(summary.projectStandards).toEqual(["CONTRIBUTING.md"]);
    expect(summary.livingDocs).toEqual(["README.md"]);
    expect(summary.missingLivingDocs).toEqual(["docs/absent.md"]);
    expect(summary.uncoveredDiffPaths).toEqual(["patterns/INDEX.md"]);
    expect(summary.ciPinProblems).toEqual(["head: .github/workflows/test.yml: a reason"]);
    expect([summary.repoId, summary.isPublic, summary.defaultBranch]).toEqual([1, false, "master"]);
    const text = JSON.stringify(summary);
    for (const mark of ["TITLE-TEXT", "BODY-TEXT", "DIFF-TEXT", "COMMIT-TEXT", "CONTENT-TEXT", "ISSUE-BODY", "HARNESS-TEXT", "PROJECT-TEXT", "LIVING-DOC-TEXT", "HEAD-REF-TEXT"]) {
      expect(text).not.toContain(mark);
    }
  });
});

describe("exitCodeFor()", () => {
  // A11.1: cli.ts previously mapped every rejection reaching import.meta.main to exit 1, which made
  // a deliberate refusal (a fork, a non-default branch, a cwd inside the repository) indistinguishable
  // from the tool crashing.
  test("a RefusalError exits 2, anything else exits 1", () => {
    expect(exitCodeFor(new RefusalError("x"))).toBe(2);
    expect(exitCodeFor(new Error("x"))).toBe(1);
    expect(exitCodeFor("not even an Error")).toBe(1);
  });
});

describe("stripControlChars()", () => {
  test("removes C0 controls and DEL but keeps tab, newline and carriage return", () => {
    // ESC-METHOD: every control character below is built from its code at run time rather than
    // typed as a \u escape, so this source file carries no raw control bytes.
    const nul = String.fromCharCode(0);
    const esc = String.fromCharCode(27);
    const del = String.fromCharCode(127);
    expect(stripControlChars("safe text")).toBe("safe text");
    expect(stripControlChars(`a${nul}b${esc}c${del}d`)).toBe("abcd");
    expect(stripControlChars("line1\tline2\nline3\r\n")).toBe("line1\tline2\nline3\r\n");
  });

  // R11-7: the first round's sanitizer covered only C0 and DEL. C1 (U+0080-U+009F, including
  // U+009B, an alternate CSI introducer some terminals still honour) and the bidi override/isolate
  // characters (U+202A-U+202E, U+2066-U+2069) reached printed output unchanged.
  test("removes the C1 control range and bidi override and isolate characters", () => {
    const csi = String.fromCharCode(0x9b);
    const nel = String.fromCharCode(0x85);
    const rlo = String.fromCharCode(0x202e);
    const lri = String.fromCharCode(0x2066);
    const input = `left${csi}mid${nel}dle${rlo}right${lri}end`;
    expect(stripControlChars(input)).toBe("leftmiddlerightend");
  });
});

describe("isCwdInsideRepo()", () => {
  // BUN-CWD: exact match, a real subdirectory, and the boundary case a bare prefix check would get
  // wrong (the same class of bug parseRepo's exact-segment check guards against in types.ts). These
  // four use synthetic, non-existent paths on purpose: realpathSync.native falls back to resolve()
  // when a path cannot be resolved, so the string-comparison behaviour is still exercised directly.
  test("the repository root itself counts as inside", () => {
    expect(isCwdInsideRepo("/repo", "/repo")).toBe(true);
  });

  test("a subdirectory of the repository counts as inside", () => {
    expect(isCwdInsideRepo(join("/repo", "tools", "pr-review"), "/repo")).toBe(true);
  });

  test("a sibling directory that merely shares the repository's name as a prefix is not inside", () => {
    expect(isCwdInsideRepo("/repo-other", "/repo")).toBe(false);
  });

  test("an unrelated directory is not inside", () => {
    expect(isCwdInsideRepo("/somewhere/else", "/repo")).toBe(false);
  });

  // R11-1: a cwd reached through a symlink (POSIX) or an NTFS junction (win32) pointing at the
  // repository root previously compared unequal to the root's own path string, even though it names
  // the same physical directory Bun would read bunfig.toml/.env from. realpathSync.native resolves
  // both sides before comparing, closing that gap.
  test("a symlink or junction pointing at the repository root resolves to the same directory", () => {
    const base = mkdtempSync(join(tmpdir(), "pr-review-realpath-"));
    const target = join(base, "target");
    mkdirSync(target);
    mkdirSync(join(target, "sub"));
    const link = join(base, "link");
    try {
      symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      rmSync(base, { recursive: true, force: true });
      throw new Error(`could not create a test symlink/junction (environment lacks the privilege?): ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      expect(isCwdInsideRepo(link, target)).toBe(true);
      expect(isCwdInsideRepo(join(link, "sub"), target)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("cwdHasAutoloadFile()", () => {
  // R11-1: Bun reads bunfig.toml and .env* only from the literal cwd (confirmed live), so a cwd
  // holding either is unsafe regardless of how it relates to REPO_ROOT -- a worktree's parent
  // clone, a subst drive, or any other alias the containment check does not name.
  function withTempDir(run: (dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-autoload-"));
    try {
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("an empty directory has no autoload file", () => {
    withTempDir((dir) => expect(cwdHasAutoloadFile(dir)).toBe(false));
  });

  test("a directory holding bunfig.toml is unsafe", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "bunfig.toml"), "");
      expect(cwdHasAutoloadFile(dir)).toBe(true);
    });
  });

  // Windows and macOS open a file under any letter case of its name, so the check ignores case.
  test.each([".env", ".env.local", ".env.production", ".ENV", ".Env.local", "Bunfig.toml", "BUNFIG.TOML"])("a directory holding %s is unsafe", (name) => {
    withTempDir((dir) => {
      writeFileSync(join(dir, name), "");
      expect(cwdHasAutoloadFile(dir)).toBe(true);
    });
  });

  test("a directory that cannot be listed is treated as unsafe, not as clean", () => {
    // Fail closed: a cwd already removed, or one this process cannot read, gives no evidence that
    // Bun would load nothing from it.
    const dir = join(tmpdir(), "pr-review-autoload-does-not-exist-" + Date.now());
    expect(cwdHasAutoloadFile(dir)).toBe(true);
  });
});

describe("reportOutcome()", () => {
  const outcome = (status: ReviewOutcome["status"]) =>
    ({
      status,
      refusal: status === "refused" ? "refused for a reason" : null,
      event: "COMMENT",
      computedEvent: "COMMENT",
      basis: "b",
      verification: { state: "passed", reasons: [] },
      severities: [],
      findings: [],
      observedInstructionCount: 0,
      reviewerOk: true,
      reviewerFailure: null,
      reviewerDiagnostic: null,
      headSha: "2".repeat(40),
      body: "body",
      posted: null,
    }) as ReviewOutcome;

  test.each([
    ["posted", 0],
    ["dry-run", 0],
    ["refused", 2],
  ] as const)("status %s exits %d", (status, code) => {
    const log = console.log;
    const error = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      expect(reportOutcome(outcome(status), true, FIXTURE_IDENTITY)).toBe(code);
    } finally {
      console.log = log;
      console.error = error;
    }
  });

  // A11.5: an allowlist rather than a denylist. Before this ruling, anything but the literal
  // "refused" exited 0, so a future or malformed status would read as success.
  test("a status this file does not recognise exits 1, not 0", () => {
    const log = console.log;
    const error = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      const weird = { ...outcome("posted"), status: "weird" } as unknown as ReviewOutcome;
      expect(reportOutcome(weird, true, FIXTURE_IDENTITY)).toBe(1);
    } finally {
      console.log = log;
      console.error = error;
    }
  });

  // A11.7: the diagnostic is the claude child's raw stderr and can carry a path or an account
  // email; pipeline.ts already scans and blanks it (T8-1), but this is a second, independent check
  // at the point of printing, exercised here on a ReviewOutcome built by hand, which bypasses
  // pipeline.ts entirely.
  test("blanks a reviewer diagnostic that carries an identifying string before printing it", () => {
    const printed: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    console.error = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const withDiagnostic = { ...outcome("dry-run"), reviewerDiagnostic: "Error at /home/fixture-user/project/file.ts" };
      reportOutcome(withDiagnostic, true, FIXTURE_IDENTITY);
      const text = printed.join("\n");
      expect(text).not.toContain("fixture-user");
      expect(text).toContain("diagnostic withheld");
    } finally {
      console.log = log;
      console.error = error;
    }
  });

  test("a reviewer diagnostic with no identifying string prints unchanged, aside from control characters", () => {
    // ESC-METHOD: the bell character is built from character code 7, never written as an escape sequence.
    const bell = String.fromCharCode(7);
    const printed: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    console.error = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const withDiagnostic = { ...outcome("dry-run"), reviewerDiagnostic: `an ordinary stderr line${bell} with a control char` };
      reportOutcome(withDiagnostic, false, FIXTURE_IDENTITY);
      const text = printed.join("\n");
      expect(text).toContain("an ordinary stderr line with a control char");
      expect(text).not.toContain(bell);
    } finally {
      console.log = log;
      console.error = error;
    }
  });

  test("strips control characters from a printed refusal", () => {
    // ESC-METHOD: the NUL character is built from character code 0, never written as an escape sequence.
    const nul = String.fromCharCode(0);
    const printed: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    console.error = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const refused = { ...outcome("refused"), refusal: `GitHub said: repositories${nul} is present but not an array` };
      reportOutcome(refused, false, FIXTURE_IDENTITY);
      const text = printed.join("\n");
      expect(text).not.toContain(nul);
      expect(text).toContain("repositories");
    } finally {
      console.log = log;
      console.error = error;
    }
  });
});

// BUN-CWD and the Task 10 stdin-timeout process.exit carry-forward, both exercised through main()
// itself with the process-level seam (cwd, exit, stdin) faked out. Neither test lets execution reach
// a GitHubClient: the cwd test's stdin.read throws if it is ever called, and the exit test's fake key
// read resolves to an empty string, which readPrivateKey refuses on its own before any network call.
class TestExit extends Error {
  constructor(public readonly code: number) {
    super(`test process would have exited with code ${code}`);
  }
}
const fakeExit = (code: number): never => {
  throw new TestExit(code);
};
const ARGV = ["review", "--pr", "7", "--app-id", "1", "--key-stdin", ...HUB_ARGS];

describe("main(): BUN-CWD", () => {
  test("refuses, before reading the key, when the cwd is the repository root", async () => {
    const stdin = {
      isTTY: false,
      read: async () => {
        throw new Error("must not read stdin: the cwd refusal must happen first");
      },
    };
    const attempt = main(ARGV, { cwd: () => REPO_ROOT, exit: fakeExit, stdin });
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
  });

  test("refuses when the cwd is a subdirectory of the repository", async () => {
    const stdin = {
      isTTY: false,
      read: async () => {
        throw new Error("must not read stdin: the cwd refusal must happen first");
      },
    };
    const attempt = main(ARGV, { cwd: () => join(REPO_ROOT, "tools", "pr-review"), exit: fakeExit, stdin });
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
  });

  test("proceeds past the cwd check from a neutral directory", async () => {
    // "Proceeds" means it reaches the key read, which then refuses on its own (empty stdin) and
    // exits via the fake, distinguishably from the RefusalError the cwd check itself throws.
    const stdin = { isTTY: false, read: async () => "" };
    const attempt = main(ARGV, { cwd: () => NEUTRAL_DIR, exit: fakeExit, stdin });
    await expect(attempt).rejects.toBeInstanceOf(TestExit);
  });
});

// Both send the App key's own token, which Bun would then print.
test.each(["review", "snapshot"])("main(): %s refuses under BUN_CONFIG_VERBOSE_FETCH, before the key is read", async (command) => {
  let reads = 0;
  const stdin = { isTTY: false, read: async () => (reads++, "") };
  process.env.BUN_CONFIG_VERBOSE_FETCH = "curl";
  try {
    const refused = await main([command, ...ARGV.slice(1)], { cwd: () => NEUTRAL_DIR, exit: fakeExit, stdin }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RefusalError);
    expect([(refused as RefusalError).code, reads]).toEqual(["verbose-fetch", 0]);
  } finally {
    delete process.env.BUN_CONFIG_VERBOSE_FETCH;
  }
});

describe("main(): stdin-refusal process.exit carry-forward", () => {
  test("exits immediately on a stdin refusal rather than only returning a code", async () => {
    const stdin = { isTTY: false, read: async () => "" };
    const error = await main(ARGV, { cwd: () => NEUTRAL_DIR, exit: fakeExit, stdin }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TestExit);
    expect((error as TestExit).code).toBe(2);
  });

  test("a console terminal on stdin is also refused through the same immediate exit", async () => {
    const stdin = { isTTY: true, read: async () => "should not be read" };
    const error = await main(ARGV, { cwd: () => NEUTRAL_DIR, exit: fakeExit, stdin }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TestExit);
    expect((error as TestExit).code).toBe(2);
  });
});

// R11-5: every test above injects a fake io, which proves the refusal LOGIC but nothing about
// whether production's real entry point (REAL_IO, bound to process.cwd/process.exit/Bun.stdin) or
// the exitCodeFor wiring in import.meta.main's catch handler is actually connected. These five spawn
// the real cli.ts as a subprocess, no io injection, and read its real exit code. stdin is always
// "ignore" (never a TTY, immediately EOF), so a run that gets past the cwd check refuses fast on an
// empty key instead of hanging on the 60 s stdin timeout.
const CLI_PATH = join(REPO_ROOT, "tools", "pr-review", "cli.ts");

function runCli(cwd: string): { exitCode: number; stderr: string } {
  const proc = Bun.spawnSync([process.execPath, CLI_PATH, "review", "--pr", "1", "--app-id", "1", "--key-stdin", ...HUB_ARGS], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  return { exitCode: proc.exitCode ?? -1, stderr: proc.stderr.toString() };
}

describe("cli.ts subprocess: BUN-CWD wiring (R11-5)", () => {
  test("a cwd inside the repository checkout exits 2", () => {
    const result = runCli(REPO_ROOT);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("working directory");
  });

  test("a neutral cwd holding bunfig.toml exits 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-subprocess-bunfig-"));
    try {
      writeFileSync(join(dir, "bunfig.toml"), "");
      const result = runCli(dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("working directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a neutral cwd holding .env.local exits 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-subprocess-env-"));
    try {
      writeFileSync(join(dir, ".env.local"), "");
      const result = runCli(dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("working directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cwd reached through a symlink or junction into the checkout exits 2", () => {
    const base = mkdtempSync(join(tmpdir(), "pr-review-subprocess-link-"));
    const link = join(base, "link");
    let linked = true;
    try {
      symlinkSync(REPO_ROOT, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      linked = false;
    }
    try {
      if (!linked) {
        throw new Error("could not create a test symlink/junction into the checkout (environment lacks the privilege?)");
      }
      const result = runCli(link);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("working directory");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a genuinely neutral cwd proceeds past the cwd check and refuses on the real empty stdin", () => {
    // Proves REAL_IO's stdin binding and the io.exit(2) carry-forward end to end, not only via the
    // fake in the describe blocks above.
    const dir = mkdtempSync(join(tmpdir(), "pr-review-subprocess-neutral-"));
    try {
      const result = runCli(dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("stdin carried no key");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reportRefusal()", () => {
  test("json: prints a status: refused object on stdout and exits 2", () => {
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const code = reportRefusal("refusing to review: the pull request's head is a, not the expected b", true);
      expect(code).toBe(2);
      expect(JSON.parse(printed.join("\n"))).toEqual({
        status: "refused",
        refusal: "refusing to review: the pull request's head is a, not the expected b",
      });
    } finally {
      console.log = log;
    }
  });

  test("plain text: prints a refused: line on stderr and exits 2", () => {
    const printed: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const code = reportRefusal("refusing to snapshot: mismatch", false);
      expect(code).toBe(2);
      expect(printed.join("\n")).toBe("refused: refusing to snapshot: mismatch");
    } finally {
      console.error = error;
    }
  });

  test("strips control characters from the message the same way reportOutcome does", () => {
    // ESC-METHOD: built from character code 0, never typed as an escape sequence.
    const nul = String.fromCharCode(0);
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      reportRefusal(`refusing${nul}now`, true);
      const text = printed.join("\n");
      expect(text).not.toContain(nul);
      expect(JSON.parse(text).refusal).toBe("refusingnow");
    } finally {
      console.log = log;
    }
  });
});

// #167: main()'s --expect-head wiring and refusal shape, exercised through main() itself with a
// fake PrSource/ReviewPoster on the io.buildSource seam -- no App key parsed for real, no network
// call, no live pull request. currentHeadSha and postReview throw if ever called: every case below
// refuses before either would run (a mismatched head is checked before the model runs on review,
// and snapshot never posts at all), so a call reaching them is this fixture catching a defect, not
// a gap in it.
const FAKE_PEM = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;
const KEY_STDIN = { isTTY: false, read: async () => FAKE_PEM };

class FakeSource implements PrSource, ReviewPoster {
  constructor(private readonly snap: PrSnapshot) {}
  async snapshot(): Promise<PrSnapshot> {
    return this.snap;
  }
  async currentHeadSha(): Promise<never> {
    throw new Error("must not be called: every #167 fixture case refuses before a post's head re-check");
  }
  async appReviewExistsOnHead(): Promise<never> {
    throw new Error("must not be called: every #167 fixture case refuses before a post");
  }
  async postReview(): Promise<never> {
    throw new Error("must not be called: every #167 fixture case refuses before a post");
  }
}

// #195: github.ts throws exactly this RefusalError from its own snapshot() for a fork pull request
// (github.ts:171), before cli.ts's snapshot command ever gets a PrSnapshot to check --expect-head
// against. Stands in for that call the same way FakeSource stands in for a clean one.
class RefusingSnapshotSource implements PrSource, ReviewPoster {
  async snapshot(): Promise<never> {
    throw new RefusalError("the pull request comes from a fork or a deleted repository; this tool reviews branches of the repository itself");
  }
  async currentHeadSha(): Promise<never> {
    throw new Error("must not be called: this fixture refuses at snapshot(), before any post could be considered");
  }
  async appReviewExistsOnHead(): Promise<never> {
    throw new Error("must not be called: this fixture refuses at snapshot(), before any post could be considered");
  }
  async postReview(): Promise<never> {
    throw new Error("must not be called: this fixture refuses at snapshot(), before any post could be considered");
  }
}

function fixtureSnapshot(headSha: string): PrSnapshot {
  return {
    repo: "owner/name",
    number: 9,
    title: "t",
    body: "b",
    baseSha: "0".repeat(40),
    headSha,
    isOpen: true,
    // #195: null rather than a real diff string. pipeline.ts refuses to call deps.runner.run() at
    // all once snapshot.diff === null, before any size check. Every "review" case that leaves
    // CliIo's buildRunner unset reaches main() with a real ClaudeCliRunner, so the null diff keeps a
    // regression in the --expect-head wiring the #167 tests pin from reaching a live claude process
    // under the account's own login. A review case without --expect-head, or with a diff, sets
    // buildRunner: without it, such a case starts claude the moment this line regresses. Checked during review of #216 with a stub claude
    // placed first on PATH when bun launched (Bun.which ignores a later change to process.env.PATH,
    // so a stub added at runtime proves nothing).
    diff: null,
    changedFiles: ["a.ts"],
    changedFilesComplete: true,
    commitMessages: ["m"],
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
    workflowText: "jobs:\n",
    ci: syntheticCiEvidence("passed", EXAMPLE_POLICY, { repoId: 1, prNumber: 7, headSha, headRef: "feat/x", defaultBranch: "master" }),
  };
}

// #195: loadIdentity is fixed here too, not only buildSource. Every "review"-command case below
// reaches main()'s identity load before runReview() is ever called, and without this the real
// loadIdentity() ran against this machine's own ~/.claude-account-identity.json and claude CLI
// account state -- a malformed file on whichever machine runs the suite would fail these for a
// reason that has nothing to do with what they test. The snapshot-command cases below return
// before main() reaches this call, so the override is inert for them.
function fixtureIo(headSha: string) {
  return {
    cwd: () => NEUTRAL_DIR,
    exit: fakeExit,
    stdin: KEY_STDIN,
    buildSource: () => new FakeSource(fixtureSnapshot(headSha)),
    loadIdentity: () => ({ ok: true as const, decl: FIXTURE_IDENTITY, declared: true, accountEmail: false }),
  };
}

describe("main(): --expect-head wiring and refusal shape (#167)", () => {
  // Proves the CLI-to-pipeline wiring (parseCliArgs's expectHead reaching runReview's options
  // literal in main()): with the literal's `expectHead: parsed.expectHead` property deleted, this
  // request no longer refuses -- the fetched head ("a"x40) is never compared against the flag, the
  // dry run proceeds, and this assertion fails (verified by deleting it and restoring, 2026-09-22).
  test("a mismatched --expect-head on review refuses as JSON, without a poster or model run", async () => {
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const argv = ["review", "--pr", "9", "--app-id", "1", "--key-stdin", "--json", "--expect-head", "b".repeat(40), ...HUB_ARGS];
      const code = await main(argv, fixtureIo("a".repeat(40)));
      expect(code).toBe(2);
      const parsed = JSON.parse(printed.join("\n"));
      expect(parsed.status).toBe("refused");
      expect(parsed.refusal).toContain("not the expected");
    } finally {
      console.log = log;
    }
  });

  test("a mismatched --expect-head on review refuses in plain text when --json is not given", async () => {
    const printed: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const argv = ["review", "--pr", "9", "--app-id", "1", "--key-stdin", "--expect-head", "1".repeat(40), ...HUB_ARGS];
      const code = await main(argv, fixtureIo("2".repeat(40)));
      expect(code).toBe(2);
      expect(printed.join("\n")).toContain("refused: refusing to review");
    } finally {
      console.error = error;
    }
  });

  // Proves the snapshot command's own three-line check: deleting it leaves this request printing
  // the fetched (wrong) snapshot and exiting 0 instead of refusing (verified by deleting it and
  // restoring, 2026-09-22) -- exactly the ablation the issue reported.
  test("a mismatched --expect-head on snapshot refuses as JSON instead of printing the wrong snapshot", async () => {
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const argv = ["snapshot", "--pr", "9", "--app-id", "1", "--key-stdin", "--expect-head", "c".repeat(40), ...HUB_ARGS];
      const code = await main(argv, fixtureIo("d".repeat(40)));
      expect(code).toBe(2);
      const parsed = JSON.parse(printed.join("\n"));
      expect(parsed).toEqual({
        status: "refused",
        refusal: "refusing to snapshot: the pull request's head is dddddddddddddddddddddddddddddddddddddddd, not the expected cccccccccccccccccccccccccccccccccccccccc",
      });
    } finally {
      console.log = log;
    }
  });

  test("a matching --expect-head on snapshot proceeds and prints the real snapshot", async () => {
    const head = "e".repeat(40);
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const argv = ["snapshot", "--pr", "9", "--app-id", "1", "--key-stdin", "--expect-head", head, ...HUB_ARGS];
      const code = await main(argv, fixtureIo(head));
      expect(code).toBe(0);
      const parsed = JSON.parse(printed.join("\n"));
      expect(parsed.headSha).toBe(head);
      expect(parsed.status).toBeUndefined();
    } finally {
      console.log = log;
    }
  });
});

// #195: the snapshot command's own github.snapshot() call sat outside the try/catch that #167 added
// around review's runReview() call, so a RefusalError github.ts throws from inside it (a fork or
// deleted-repo pull request, github.ts:171, or a non-default base branch, github.ts:175) reached
// import.meta.main's plain-text handler even though snapshot's own --json is always true
// (parseCliArgs above), unlike every other refusal snapshot or review can produce. Ablation:
// narrowing the try in cli.ts back to wrap only the runReview() branch makes this throw out of
// main() uncaught instead of being returned, and this test fails with that thrown RefusalError
// surfacing as an unhandled rejection rather than exit code 2 (verified by narrowing and
// restoring, 2026-09-23).
describe("main(): snapshot's own refusals reach the same JSON shape as review's (#195)", () => {
  test("a RefusalError from github.snapshot() reports as {status, refusal} JSON, not an uncaught throw", async () => {
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const io = { cwd: () => NEUTRAL_DIR, exit: fakeExit, stdin: KEY_STDIN, buildSource: () => new RefusingSnapshotSource() };
      const argv = ["snapshot", "--pr", "9", "--app-id", "1", "--key-stdin", ...HUB_ARGS];
      const code = await main(argv, io);
      expect(code).toBe(2);
      const parsed = JSON.parse(printed.join("\n"));
      expect(parsed).toEqual({
        status: "refused",
        refusal: "the pull request comes from a fork or a deleted repository; this tool reviews branches of the repository itself",
      });
    } finally {
      console.log = log;
    }
  });
});

// #146: main()'s real client, with only the network faked. Every other case here replaces
// buildSource, so without this one a wrong or missing profile in cli.ts would first fail live.
describe("main(): the token profile (#146)", () => {
  test.each(["review", "snapshot"])("%s mints with the post profile", async (command) => {
    const requested: unknown[] = [];
    const realFetch = globalThis.fetch;
    const log = console.log;
    globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const path = new URL(String(input)).pathname;
      if (path === "/app") return Response.json({ permissions: { pull_requests: "write" } });
      if (path === "/repos/owner/name/installation") return Response.json({ id: 42, repository_selection: "selected" });
      if (path === "/app/installations/42/access_tokens") requested.push(JSON.parse(String(init.body)).permissions);
      return Response.json({ message: "stop here" }, { status: 422 });
    }) as unknown as typeof fetch;
    console.log = () => {};
    try {
      const { buildSource: _real, ...io } = fixtureIo("a".repeat(40));
      const buildRunner = (): ReviewerRunner => ({
        run: async () => {
          throw new Error("must not be called: the mint fails first");
        },
      });
      await expect(main([command, "--pr", "9", "--app-id", "1", "--key-stdin", ...HUB_ARGS], { ...io, buildRunner })).rejects.toThrow("422");
    } finally {
      globalThis.fetch = realFetch;
      console.log = log;
    }
    expect(requested).toEqual([{ pull_requests: "write", contents: "read", checks: "read", issues: "read", actions: "read" }]);
  });
});

// #146: a repository gets the policy its hub config entry gives it, and one with no entry gets no
// review. main() resolves the policy after the BUN-CWD check and before the key is read, so a
// refusal here never reads stdin, never builds a GitHub client, and never makes a network call.
describe("main(): the repository policy (#146)", () => {
  const listed = writeHubConfig("listed.json", [
    entry({ repo: "owner/other" }),
    entry({
      requiredChecks: [
        { name: "build", appSlug: "github-actions" },
        { name: "docs", appSlug: "github-actions", workflowPath: ".github/workflows/docs.yml" },
        { name: "CodeQL", appSlug: "github-advanced-security" },
      ],
    }),
  ]);
  const partlyInvalid = writeHubConfig("partly-invalid.json", [entry({ repo: "owner/other", ciWorkflowPath: "../x.yml" }), entry()]);

  // Every seam that would mean the run got past the policy records the call instead.
  function spyIo(snap: Partial<PrSnapshot> = {}) {
    const calls = { stdin: 0, buildSource: [] as unknown[][] };
    const io = {
      cwd: () => NEUTRAL_DIR,
      exit: fakeExit,
      stdin: {
        isTTY: false,
        read: async () => {
          calls.stdin++;
          return FAKE_PEM;
        },
      },
      buildSource: (...args: unknown[]) => {
        calls.buildSource.push(args);
        return new FakeSource({ ...fixtureSnapshot("a".repeat(40)), repo: "owner/example", ...snap });
      },
      // A clean review, so the computed event turns on verification alone.
      buildRunner: (): ReviewerRunner => ({
        run: async () => ({ ok: true, output: { summary: "s", findings: [], observed_instructions: [] }, model: "claude-opus-5-5", tools: ["StructuredOutput"] }),
      }),
      loadIdentity: () => ({ ok: true as const, decl: FIXTURE_IDENTITY, declared: true, accountEmail: false }),
    };
    return { io, calls };
  }

  async function capture(argv: string[], io: Parameters<typeof main>[1]) {
    const out: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    console.error = (...args: unknown[]) => err.push(args.join(" "));
    try {
      const code = await main(argv, io);
      return { code, out: out.join("\n"), err: err.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  const base = ["--pr", "9", "--app-id", "1", "--key-stdin"];

  // This repository included: nothing is built in, so its own pull requests need the file too.
  test.each(["review", "snapshot"])("%s with no --config or no --repo is a usage error, before the key is read", async (command) => {
    for (const flags of [["--repo", DEFAULT_REPO], ["--config", listed], []]) {
      const { io, calls } = spyIo();
      const result = await capture([command, ...base, ...flags], io);
      expect(result.code).toBe(1);
      expect(result.err).toContain("usage error");
      expect(calls.stdin).toBe(0);
      expect(calls.buildSource).toEqual([]);
    }
  });

  test.each(["owner/unlisted", DEFAULT_REPO])("%s, which the file does not list, refuses, naming no path and no other repository", async (repo) => {
    const { io, calls } = spyIo();
    const result = await capture(["review", ...base, "--json", "--repo", repo, "--config", listed], io);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.out).status).toBe("refused");
    for (const text of [result.out, result.err]) {
      expect(text).not.toContain(CONFIG_DIR);
      expect(text).not.toContain("listed.json");
      expect(text).not.toContain("owner/other");
      expect(text).not.toContain("owner/example");
      expect(text).not.toContain("build");
    }
    expect(calls.stdin).toBe(0);
    expect(calls.buildSource).toEqual([]);
  });

  // One invalid entry stops every repository in the file, the valid one included.
  test.each(["owner/other", "owner/example"])("a file with one invalid entry refuses %s before the key is read, naming the entry's key path", async (repo) => {
    const { io, calls } = spyIo();
    const result = await capture(["snapshot", ...base, "--repo", repo, "--config", partlyInvalid], io);
    expect(result.code).toBe(2);
    const refusal = JSON.parse(result.out).refusal as string;
    expect(refusal).toContain("the hub config is invalid");
    expect(refusal).toContain("repos[0].ciWorkflowPath");
    expect(refusal).not.toContain("owner/");
    expect(result.out).not.toContain(CONFIG_DIR);
    expect(calls.stdin).toBe(0);
    expect(calls.buildSource).toEqual([]);
  });

  test("a listed repository proceeds, and the client is built with that entry and this checkout's harness standards", async () => {
    const { io, calls } = spyIo();
    const result = await capture(["snapshot", ...base, "--repo", "owner/example", "--config", listed], io);
    expect(result.code).toBe(0);
    expect(calls.buildSource.length).toBe(1);
    expect(calls.buildSource[0]![0]).toBe("owner/example");
    expect(calls.buildSource[0]![4]).toEqual(resolveReviewer("owner/example", listed).policy);
    expect(calls.buildSource[0]![5]).toEqual(loadHarnessStandards());
    // Verification in the summary is computed under the entry's checks, not this repository's.
    const summary = JSON.parse(result.out);
    expect(summary.verification.reasons.join(" ")).toContain('"build"');
    expect(summary.verification.reasons.join(" ")).not.toContain(EXAMPLE_POLICY.requiredChecks[0]!.name);
  });

  // Without its harness standards there is no review to run, so the App key must stay unread.
  test.each(["review", "snapshot"])("%s stops before the key is read when the harness standards cannot be loaded", async (command) => {
    const { io, calls } = spyIo();
    const loadHarnessStandards = () => {
      throw new Error("no harness standards");
    };
    const attempt = capture([command, ...base, "--repo", "owner/example", "--config", listed], { ...io, loadHarnessStandards });
    await expect(attempt).rejects.toThrow("no harness standards");
    expect(calls.stdin).toBe(0);
    expect(calls.buildSource).toEqual([]);
  });

  // main() must hand runReview the resolved policy. With another entry's passed instead, the
  // pipeline's repo guard refuses this owner/example snapshot.
  test("a review run passes the resolved policy to runReview", async () => {
    const { io } = spyIo();
    const result = await capture(["review", ...base, "--json", "--repo", "owner/example", "--config", listed], io);
    expect(result.code).toBe(0);
    const outcome = JSON.parse(result.out);
    expect(outcome.status).toBe("dry-run");
    expect(outcome.verification.reasons.join(" ")).toContain('"build"');
    for (const check of EXAMPLE_POLICY.requiredChecks) expect(outcome.verification.reasons.join(" ")).not.toContain(check.name);
  });

  // The entry's mode decides whether an approval can be posted at all. A dry run reports the event
  // a posting run would post, and both runs here compute APPROVE.
  test("an entry in comment-only mode limits the run to COMMENT with no --comment-only flag, and one in post mode does not", async () => {
    const approvable = (repo: string): Partial<PrSnapshot> => ({
      repo,
      diff: "diff --git a/a.ts b/a.ts",
      workflowText: "jobs:\n  build:\n    runs-on: x\n",
      ci: syntheticCiEvidence(
        "passed",
        { ...EXAMPLE_POLICY, ciWorkflowPath: ".github/workflows/ci.yml", requiredChecks: [{ name: "build", appSlug: "github-actions" }] },
        { repoId: 1, prNumber: 7, headSha: "a".repeat(40), headRef: "feat/x", defaultBranch: "master" },
      ),
    });
    const modes = writeHubConfig("modes.json", [entry(), entry({ repo: "owner/quiet", mode: "comment-only" })]);
    const events: Record<string, unknown> = {};
    for (const repo of ["owner/example", "owner/quiet"]) {
      const { io } = spyIo(approvable(repo));
      const result = await capture(["review", ...base, "--json", "--repo", repo, "--config", modes], io);
      const outcome = JSON.parse(result.out);
      events[repo] = [outcome.status, outcome.computedEvent, outcome.event];
    }
    expect(events).toEqual({
      "owner/example": ["dry-run", "APPROVE", "APPROVE"],
      "owner/quiet": ["dry-run", "APPROVE", "COMMENT"],
    });
  });

  // The id comes from the config, so a posting run looks for the reviews of the App that would post this one.
  test.each<[boolean, number, string | undefined, number]>([
    [false, 0, undefined, 1],
    [true, 2, "already-reviewed", 0],
  ])("a posting run asks whether the entry's App already reviewed the head, and an answer of %p exits %d", async (exists, code, refusalCode, posts) => {
    const asked: unknown[][] = [];
    let posted = 0;
    const { io } = spyIo();
    const buildSource = (): PrSource & ReviewPoster => ({
      snapshot: async () => ({ ...fixtureSnapshot("a".repeat(40)), repo: "owner/example" }),
      currentHeadSha: async () => "a".repeat(40),
      appReviewExistsOnHead: async (...args) => (asked.push(args), exists),
      postReview: async () => (posted++, { id: 1, htmlUrl: "https://example.test/review/1" }),
    });
    const over = {
      ...io,
      buildSource,
      loadIdentity: () => ({ ok: true as const, decl: { ...FIXTURE_IDENTITY, emails: ["account@example.test"] }, declared: true, accountEmail: true }),
      toolState: () => ({ revision: "c".repeat(40), dirty: false }),
    };
    const result = await capture(["review", ...base, "--post", "--json", "--repo", "owner/example", "--config", listed], over);
    expect([result.code, JSON.parse(result.out).refusalCode ?? undefined, posted]).toEqual([code, refusalCode, posts]);
    expect(asked).toEqual([[1001, "a".repeat(40)]]);
  });

  // #146: the operator's term list, which a public repository's review is checked against.
  describe("--terms", () => {
    const writeTerms = (name: string, content: string): string => {
      const path = join(CONFIG_DIR, name);
      writeFileSync(path, content);
      return path;
    };
    const review = ["review", ...base, "--repo", "owner/example", "--config", listed];
    const withDiff = { diff: "diff --git a/a.ts b/a.ts" };
    const terms = writeTerms("terms.json", JSON.stringify({ terms: ["Private Project"], staleIds: [] }));

    // Whatever carries the term, nothing the run prints may repeat it or name the list.
    test.each([[[]], [["--json"]]])("a listed term in a public repository's review refuses and is printed nowhere, flags %p", async (flags) => {
      const { io } = spyIo({ ...withDiff, isPublic: true, changedFiles: [".github/private project.yml"] });
      const buildRunner = (): ReviewerRunner => ({ run: async () => ({ ok: false, reason: "the reviewer run failed", diagnostic: "private project" }) });
      const result = await capture([...review, ...flags, "--terms", terms], { ...io, buildRunner });
      expect(result.code).toBe(2);
      expect(result.out + result.err).toContain("personal term #1");
      expect(result.out + result.err).not.toMatch(/private.project|terms\.json/i);
    });

    test("a clean review of a public repository goes ahead", async () => {
      const { io } = spyIo({ ...withDiff, isPublic: true });
      const result = await capture([...review, "--json", "--terms", terms], io);
      expect([result.code, JSON.parse(result.out).status]).toEqual([0, "dry-run"]);
    });

    test("a commit id the list file names in staleIds refuses the review", async () => {
      const path = writeTerms("stale-ids.json", JSON.stringify({ terms: ["Private Project"], staleIds: ["abcdef1"] }));
      const { io } = spyIo({ ...withDiff, isPublic: true });
      const buildRunner = (): ReviewerRunner => ({
        run: async () => ({ ok: true, output: { summary: "see abcdef1234", findings: [], observed_instructions: [] }, model: "claude-opus-5-5", tools: ["StructuredOutput"] }),
      });
      const result = await capture([...review, "--json", "--terms", path], { ...io, buildRunner });
      expect(result.code).toBe(2);
      expect(JSON.parse(result.out).refusalCode).toBe("public-scan-hit");
      expect(result.out + result.err).not.toContain("abcdef1");
    });

    // Read as an empty list, either file would turn the commit id check off with nothing said. The
    // exporter's key beside it is no error, because the file is shared.
    test.each([
      ["left out", { terms: ["Private Project"], excludeMcpServers: [] }],
      ["misspelled", { terms: ["Private Project"], staleIDs: ["abcdef1"] }],
    ])("a list file with the staleIds key %s refuses before the key is read, and says which key", async (_label, content) => {
      const { io, calls } = spyIo({ ...withDiff, isPublic: true });
      const result = await capture([...review, "--json", "--terms", writeTerms("no-stale-ids.json", JSON.stringify(content))], io);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.out).refusal).toContain('has no "staleIds" list');
      expect(result.out + result.err).not.toMatch(/Private Project|abcdef1|no-stale-ids/);
      expect(calls.stdin).toBe(0);
    });

    test("an empty staleIds list is accepted beside a key another tool reads", async () => {
      const path = writeTerms("shared.json", JSON.stringify({ terms: ["Private Project"], staleIds: [], excludeMcpServers: [] }));
      const { io } = spyIo({ ...withDiff, isPublic: true });
      const result = await capture([...review, "--json", "--terms", path], io);
      expect([result.code, JSON.parse(result.out).status]).toEqual([0, "dry-run"]);
    });

    test("without it a public repository refuses and the model never runs", async () => {
      const { io } = spyIo({ ...withDiff, isPublic: true });
      const buildRunner = (): ReviewerRunner => ({
        run: async () => {
          throw new Error("must not be called: no list was given");
        },
      });
      const result = await capture([...review, "--json"], { ...io, buildRunner });
      expect(result.code).toBe(2);
      expect(JSON.parse(result.out)).toMatchObject({ status: "refused", refusalCode: "public-scan-unavailable" });
    });

    // The last is an entry premerge's own matcher would find and this scan would look for as nothing.
    test.each([
      ["missing", null],
      ["not JSON", "Private Project"],
      ["an empty list", '{"terms":[],"staleIds":[]}'],
      ["one that repeats the terms key", '{"terms":["Private Project"],"terms":["Other"],"staleIds":[]}'],
      ["one whose staleIds are not commit ids", '{"terms":["Private Project"],"staleIds":["Private Project"]}'],
      ["one whose staleIds are null", '{"terms":["Private Project"],"staleIds":null}'],
      ["a blank entry", '{"terms":["Private Project"," "],"staleIds":[]}'],
      ["an entry of only a soft hyphen", JSON.stringify({ terms: ["Private Project", String.fromCharCode(0xad)], staleIds: [] })],
    ])("a list that is %s refuses before the key is read, even for a private repository", async (_label, content) => {
      const path = content === null ? join(CONFIG_DIR, "absent-list.json") : writeTerms("bad-list.json", content);
      const { io, calls } = spyIo({ ...withDiff, isPublic: false });
      const result = await capture([...review, "--json", "--terms", path], io);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.out).status).toBe("refused");
      expect(result.out + result.err).not.toMatch(/Private Project|-list\.json/);
      expect(calls.stdin).toBe(0);
      expect(calls.buildSource).toEqual([]);
    });
  });
});
