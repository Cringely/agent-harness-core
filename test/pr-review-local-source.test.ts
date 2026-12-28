// Tests for tools/pr-review/local-source.ts and snapshot.ts against a real temporary git
// repository. The property that matters most: project standards are read at the BASE commit, so a
// change that edits CONTRIBUTING.md is reviewed against the version it is trying to replace.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { uncoveredDiffPaths } from "../tools/pr-review/diff-coverage";
import { boundCheckRuns } from "../tools/pr-review/check-binding";
import { LocalGitSource, syntheticCiEvidence } from "../tools/pr-review/local-source";
import { linkedIssueNumbers, selectHeadFiles } from "../tools/pr-review/snapshot";
import { MAX_HEAD_FILE_BYTES, RefusalError, type RepoPolicy } from "../tools/pr-review/types";
import { computeVerification } from "../tools/pr-review/verdict";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

const HARNESS = [{ path: "core/claude/rules/fix-quality.md", content: "HARNESS TEXT" }];

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function write(dir: string, path: string, content: string | Buffer) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "pr-review-local-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "Fixture Person");
  git(dir, "config", "user.email", "fixture@example.test");
  git(dir, "config", "core.autocrlf", "false");
  write(dir, "CONTRIBUTING.md", "BASE CONTRIBUTING\n");
  write(dir, "README.md", "BASE README\n");
  write(dir, "tools/pr-review/README.md", "BASE PR-REVIEW README\n");
  write(dir, ".github/workflows/test.yml", "jobs:\n");
  write(dir, ".github/workflows/ci.yml", "OTHER WORKFLOW\n");
  write(dir, "src/a.ts", "export const a = 1;\n");
  write(dir, "src/removed.ts", "gone\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, "CONTRIBUTING.md", "HEAD CONTRIBUTING\n");
  // Written so base and head copies differ: a living-docs test that read HEAD instead of BASE
  // would still pass if this file only had one version across both commits.
  write(dir, "README.md", "HEAD README\n");
  write(dir, "src/a.ts", "export const a = 2;\n");
  write(dir, "big.txt", "x".repeat(MAX_HEAD_FILE_BYTES + 1));
  write(dir, "blob.bin", Buffer.from([0x00, 0x01, 0x02]));
  rmSync(join(dir, "src/removed.ts"));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "feat: change a", "-m", "second paragraph");
  const head = git(dir, "rev-parse", "HEAD");
  return { dir, base, head };
}

describe("LocalGitSource.snapshot()", () => {
  test("assembles the diff, files, commits and base-commit context", async () => {
    const { dir, base, head } = makeRepo();
    const issues = [{ number: 98, title: "issue", body: "issue body" }];
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS, issues, title: "T", body: "B" }).snapshot();

    expect(snap.baseSha).toBe(base);
    expect(snap.headSha).toBe(head);
    expect(snap.repo).toBe("local");
    expect(snap.number).toBeNull();
    expect(snap.isOpen).toBe(true);
    expect(snap.title).toBe("T");
    expect(snap.body).toBe("B");
    expect(snap.linkedIssues).toEqual(issues);
    expect(snap.diff).toContain("-export const a = 1;");
    expect(snap.diff).toContain("+export const a = 2;");
    expect(snap.changedFiles).toEqual(["CONTRIBUTING.md", "README.md", "big.txt", "blob.bin", "src/a.ts", "src/removed.ts"]);
    expect(snap.commitMessages).toEqual(["feat: change a\n\nsecond paragraph"]);
    expect(snap.headFiles.map((f) => f.path)).toEqual(["CONTRIBUTING.md", "README.md", "src/a.ts"]);
    expect(snap.omittedFiles).toEqual(["big.txt", "blob.bin"]);
    expect(snap.workflowText).toBe("jobs:\n");
    expect(snap.changedFilesComplete).toBe(true);
  });

  // Two commits built through the index alone, because Windows cannot create most of these files.
  // One entry per kind of change: an edit, a mode change, a deletion, a rename, an edited copy of
  // the renamed file, a submodule and new files whose names git quotes or whose names imitate a header.
  function makeOddlyNamedChange() {
    const { dir, base } = makeRepo();
    const run = (stdin: string | Buffer, ...args: string[]) => {
      const proc = Bun.spawnSync(["git", "-C", dir, "-c", "core.protectNTFS=false", ...args], { stdin: typeof stdin === "string" ? Buffer.from(stdin) : stdin, stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
      return proc.stdout.toString().trim();
    };
    const blob = (text: string) => run(text, "hash-object", "-w", "--stdin");
    const commit = (parent: string, entries: Array<[mode: string, id: string, path: string]>) => {
      run(entries.map(([mode, id, path]) => `${mode} ${id}\t${path}\0`).join(""), "update-index", "-z", "--index-info");
      return run("", "commit-tree", run("", "write-tree"), "-p", parent, "-m", "m");
    };
    const NONE = "0".repeat(40);
    const longText = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const long = blob(longText);
    const from = commit(base, [
      ["100644", blob("one\n\nsame\n"), "foo b/bar"],
      ["100644", blob("run"), "run me.sh"],
      ["100644", blob("gone"), 'quo"te'],
      ["100644", long, "foo"],
    ]);
    const added = ["empty file", "back\\slash\\303", "caf\u00e9.md", "tab\there", "x\ndiff --git a/hidden b/hidden", "a b/a", "-- a"];
    const to = commit(from, [
      ["100644", blob("two\ndiff --git a/hidden b/hidden\n\nsame\n"), "foo b/bar"],
      ["100755", blob("run"), "run me.sh"],
      ["0", NONE, 'quo"te'],
      ["0", NONE, "foo"],
      ["100644", long, "bar b/foo b/bar"],
      ["100644", blob(`${longText}\nmore`), "foo again"],
      ["160000", base, "sub module"],
      ...added.map((path, i): [string, string, string] => ["100644", blob(i === 0 ? "" : path), path]),
    ]);
    // One more commit adding a file whose name is the single byte 0xFF, which is not UTF-8.
    run(Buffer.concat([Buffer.from(`100644 ${blob("x")}\t`), Buffer.of(0xff, 0)]), "update-index", "-z", "--index-info");
    const toUnreadableName = run("", "commit-tree", run("", "write-tree"), "-p", to, "-m", "m");
    return { dir, from, to, toUnreadableName, changed: ["foo b/bar", "run me.sh", 'quo"te', "foo", "bar b/foo b/bar", "foo again", "sub module", ...added].sort() };
  }

  test("the diff covers every changed file, whatever its name", async () => {
    const { dir, from, to, changed } = makeOddlyNamedChange();
    const snap = await new LocalGitSource({ repoDir: dir, base: from, head: to, checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect([...snap.changedFiles].sort()).toEqual(changed);
    expect(snap.diff).toContain("rename from foo\n");
    expect(snap.uncoveredDiffPaths).toEqual([]);
  });

  test("a file left out of that diff is uncovered, and nothing else is", async () => {
    const { dir, from, to, changed } = makeOddlyNamedChange();
    // Git writes the sections and the names in one order.
    const sections = `${git(dir, "diff", "--no-renames", from, to)}\n`.split(/^(?=diff --git )/m);
    const listing = git(dir, "diff", "--no-renames", "--numstat", "-z", from, to).split("\0").filter(Boolean).map((entry) => {
      const [added, deleted, ...name] = entry.split("\t");
      return { names: [name.join("\t")], added: Number(added), deleted: Number(deleted), removed: ["foo", 'quo"te'].includes(name.join("\t")) };
    });
    const names = listing.flatMap((file) => file.names);
    expect([...names].sort()).toEqual(changed);
    expect(sections.length).toBe(names.length);
    for (const [i, name] of names.entries()) {
      expect(uncoveredDiffPaths(sections.filter((_, j) => j !== i).join(""), listing)).toEqual([name]);
    }
  });

  test("the diff covers every changed file, whatever its content", async () => {
    const { dir } = makeRepo();
    const LS = String.fromCharCode(0x2028);
    const contents: Record<string, [from: string | Buffer | null, to: string | Buffer | null]> = {
      "crlf.txt": ["a\r\nb\r\n", "a\r\nc\r\n"],
      "lone-cr.txt": ["a\rb\r", "a\rc\r\n\rd"],
      "separators.txt": [`f${LS}() {\n1\n2\n3\n4\n5\n`, `f${LS}() {\n1\n2\n3\n4\n5${LS}@@ -1 +1 @@\n`],
      "headers.sql": ["-- a/x\n++ b/x\n@@ -1 +1 @@\n", "++ b/x\n-- a/y\n\\ No newline at end of file\n"],
      "newline-added.txt": ["a", "a\n"],
      "newline-removed.txt": ["a\n", "a"],
      "latin1.txt": [Buffer.from([0x61, 0xe9, 0x0a, 0xe2, 0x0a]), Buffer.from([0xe9, 0x0a, 0xf0, 0x9f, 0x0a, 0x62])],
      "image.bin": [Buffer.from([0, 1]), Buffer.from([0, 2])],
      "new.bin": [null, Buffer.from([0, 10, 0])],
      "emptied.txt": ["a\n", ""],
      "filled.txt": ["", "a\n"],
      "empty-deleted.txt": ["", null],
      "to-link.txt": ["a\n", null],
      "to-link-with-a-line-kept.txt": ["a\nb", null],
      "to-link.bin": [Buffer.from([0, 1]), null],
      "before.txt": [`${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n`, null],
      "after.txt": [null, `${Array.from({ length: 20 }, (_, i) => `line ${i === 9 ? "nine" : i}`).join("\n")}\nmore`],
    };
    const LINKS: Record<string, string> = { "to-link.txt": "a\n", "to-link-with-a-line-kept.txt": "b", "to-link.bin": "b" };
    const commit = (side: 0 | 1) => {
      for (const [path, pair] of Object.entries(contents)) {
        const content = pair[side];
        if (content === null) rmSync(join(dir, path), { force: true });
        else write(dir, path, content);
      }
      git(dir, "add", "-A");
      // Links through the index, because Windows needs a privilege to create one.
      if (side === 1) {
        for (const [path, target] of Object.entries(LINKS)) {
          write(dir, ".git/link-target", target);
          git(dir, "update-index", "--add", "--cacheinfo", `120000,${git(dir, "hash-object", "-w", "--no-filters", ".git/link-target")},${path}`);
        }
      }
      git(dir, "commit", "-q", "-m", "m");
    };
    commit(0);
    commit(1);
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect([...snap.changedFiles].sort()).toEqual(Object.keys(contents).sort());
    expect(snap.diff!.split("diff --git a/to-link.txt b/to-link.txt\n").length).toBe(3);
    expect(snap.diff).toContain("rename from before.txt\n");
    expect(snap.uncoveredDiffPaths).toEqual([]);
  });

  test("a removed file is covered when it ends the diff", async () => {
    const { dir } = makeRepo();
    write(dir, "z.ts", "z\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "m");
    git(dir, "rm", "-q", "z.ts");
    git(dir, "commit", "-q", "-m", "m");
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.changedFiles).toEqual(["z.ts"]);
    expect(snap.uncoveredDiffPaths).toEqual([]);
  });

  // On Windows git reads a backslash in a path argument as a slash.
  test("a type change is counted whatever the file's name", async () => {
    const { dir } = makeRepo();
    git(dir, "config", "core.protectNTFS", "false");
    for (const [mode, content] of [["100644", "a\nb"], ["120000", "b"]] as const) {
      write(dir, ".git/content", content);
      git(dir, "update-index", "--add", "--cacheinfo", `${mode},${git(dir, "hash-object", "-w", "--no-filters", ".git/content")},a\\link`);
      git(dir, "commit", "-q", "-m", "m");
    }
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.changedFiles).toEqual(["a\\link"]);
    expect(snap.uncoveredDiffPaths).toEqual([]);
  });

  // Git for Windows sets a text conversion for .doc, .pdf and .rtf files itself.
  test("a text conversion the operator has set up does not replace the content", async () => {
    const { dir } = makeRepo();
    git(dir, "config", "diff.fixture.textconv", "echo converted");
    write(dir, ".git/info/attributes", "*.ts diff=fixture\n*.bin diff=fixture\n");
    write(dir, "src/a.ts", "export const a = 3;\n");
    write(dir, "blob.bin", Buffer.from([0x00, 0x03]));
    git(dir, "commit", "-q", "-a", "-m", "m");
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.diff).toContain("+export const a = 3;\n");
    expect(snap.uncoveredDiffPaths).toEqual([]);
  });

  test("a changed file whose name is not UTF-8 is uncovered", async () => {
    const { dir, to, toUnreadableName } = makeOddlyNamedChange();
    const snap = await new LocalGitSource({ repoDir: dir, base: to, head: toUnreadableName, checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.uncoveredDiffPaths).toEqual([String.fromCharCode(0xfffd)]);
  });

  test("the operator's own diff settings do not change what the diff covers", async () => {
    const { dir, from, to } = makeOddlyNamedChange();
    for (const [key, value] of [["diff.noprefix", "true"], ["diff.submodule", "log"], ["core.quotePath", "false"], ["diff.renames", "copies"], ["diff.suppressBlankEmpty", "true"]]) git(dir, "config", key!, value!);
    const snap = await new LocalGitSource({ repoDir: dir, base: from, head: to, checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.uncoveredDiffPaths).toEqual([]);
  });

  test("project standards are the base commit's copy, even when the change edits it", async () => {
    const { dir } = makeRepo();
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.projectStandards).toEqual([{ path: "CONTRIBUTING.md", content: "BASE CONTRIBUTING\n" }]);
    expect(snap.headFiles.find((f) => f.path === "CONTRIBUTING.md")?.content).toBe("HEAD CONTRIBUTING\n");
  });

  test("a project standards file absent at the base commit refuses", async () => {
    const { dir } = makeRepo();
    const policy = { ...EXAMPLE_POLICY, projectStandards: ["CONTRIBUTING.md", "docs/absent.md"] };
    const attempt = new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy, harnessStandards: HARNESS }).snapshot();
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
  });

  test("harness standards are the caller's", async () => {
    const { dir } = makeRepo();
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.harnessStandards).toEqual(HARNESS);
  });

  test("a living document absent at the base commit is listed as missing", async () => {
    const { dir } = makeRepo();
    const policy = { ...EXAMPLE_POLICY, livingDocs: ["docs/absent.md", "README.md"] };
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy, harnessStandards: HARNESS }).snapshot();
    expect(snap.missingLivingDocs).toEqual(["docs/absent.md"]);
    expect(snap.livingDocs).toEqual([{ path: "README.md", content: "BASE README\n" }]);
  });

  // #217: same base-commit mechanism as project standards above.
  test("living documents are the base commit's copy", async () => {
    const { dir } = makeRepo();
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot();
    expect(snap.livingDocs).toEqual([
      { path: "README.md", content: "BASE README\n" },
      { path: "tools/pr-review/README.md", content: "BASE PR-REVIEW README\n" },
    ]);
  });

  test("an unknown revision rejects rather than reviewing something else", async () => {
    const { dir } = makeRepo();
    await expect(new LocalGitSource({ repoDir: dir, base: "no-such-rev", head: "HEAD", checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot()).rejects.toThrow();
  });

  // #318: the workflow and the synthetic check names both come from the policy handed in.
  test("reads the policy's own workflow at the base commit and builds runs for the policy's own checks", async () => {
    const { dir } = makeRepo();
    const policy: RepoPolicy = {
      ...EXAMPLE_POLICY,
      repo: "owner/example",
      ciWorkflowPath: ".github/workflows/ci.yml",
      requiredChecks: [{ name: "ci", appSlug: "github-actions" }],
      powershellSuiteCoverage: false,
    };
    const snap = await new LocalGitSource({ repoDir: dir, base: "HEAD~1", head: "HEAD", checks: "passed", policy, harnessStandards: HARNESS }).snapshot();
    expect(snap.workflowText).toBe("OTHER WORKFLOW\n");
    expect(snap.ci.checkRuns).toEqual([{ id: 1, name: "ci", appSlug: "github-actions", status: "completed", conclusion: "success" }]);
    expect(boundCheckRuns(snap.ci, policy, policy.requiredChecks[0]!)).toHaveLength(1);
    expect([snap.ci.headSha, snap.ci.headRef, snap.ci.defaultBranch]).toEqual([snap.headSha, snap.headRef, snap.defaultBranch]);
    expect(snap.extraWorkflowTexts).toEqual({});
  });

  // #349: a check's own workflow is read at the base commit beside ciWorkflowPath, null where absent.
  test("reads each per-check workflow at the base commit", async () => {
    const { dir, base } = makeRepo();
    // Present only at the head, so reading the head instead of the base would find it.
    write(dir, ".github/workflows/head-only.yml", "jobs: {}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "head-only workflow");
    const policy: RepoPolicy = {
      ...EXAMPLE_POLICY,
      repo: "owner/example",
      ciWorkflowPath: ".github/workflows/test.yml",
      requiredChecks: [
        { name: "a", appSlug: "github-actions" },
        { name: "b", appSlug: "github-actions", workflowPath: ".github/workflows/ci.yml" },
        { name: "c", appSlug: "github-actions", workflowPath: ".github/workflows/head-only.yml" },
      ],
      powershellSuiteCoverage: false,
    };
    const snap = await new LocalGitSource({ repoDir: dir, base, head: "HEAD", checks: "passed", policy, harnessStandards: HARNESS }).snapshot();
    expect(snap.workflowText).toBe("jobs:\n");
    expect(snap.extraWorkflowTexts).toEqual({ ".github/workflows/ci.yml": "OTHER WORKFLOW\n", ".github/workflows/head-only.yml": null });
  });

  test("scans the configured workflow and the local files it calls for unpinned references, at both commits", async () => {
    const { dir } = makeRepo();
    const commitAction = (uses: string) => {
      write(dir, ".github/workflows/test.yml", "jobs: { a: { steps: [{ uses: ./tools/setup }] } }\n");
      write(dir, "tools/setup/action.yml", `runs: { using: composite, steps: [{ uses: '${uses}' }] }\n`);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "action");
      return git(dir, "rev-parse", "HEAD");
    };
    const pinned = commitAction(`x/y@${"a".repeat(40)}`);
    const loosened = commitAction("x/y@v1");
    const problems = async (base: string, head: string) =>
      (await new LocalGitSource({ repoDir: dir, base, head, checks: "passed", policy: EXAMPLE_POLICY, harnessStandards: HARNESS }).snapshot()).ciPinProblems;
    expect(await problems(pinned, pinned)).toEqual([]);
    expect((await problems(pinned, loosened)).map((p) => p.split(": ")[0])).toEqual(["head"]);
    expect((await problems(loosened, pinned)).map((p) => p.split(": ")[0])).toEqual(["base"]);
  });

  test("refuses to construct with a per-check workflow path outside .github/workflows", () => {
    const policy = { ...EXAMPLE_POLICY, requiredChecks: [{ name: "a", appSlug: "github-actions", workflowPath: "../x.yml" }] } as unknown as RepoPolicy;
    expect(() => new LocalGitSource({ repoDir: ".", base: "HEAD~1", head: "HEAD", checks: "passed", policy, harnessStandards: HARNESS })).toThrow();
  });

  test.each([
    ["no policy", undefined],
    ["a dot-dot workflow path", { ...EXAMPLE_POLICY, ciWorkflowPath: ".github/workflows/../../x.yml" }],
    ["a non-string workflow path", { ...EXAMPLE_POLICY, ciWorkflowPath: 7 }],
    ["a dot-dot living document path", { ...EXAMPLE_POLICY, livingDocs: ["../x.md"] }],
    ["a dot-dot project standards path", { ...EXAMPLE_POLICY, projectStandards: ["../x.md"] }],
  ])("refuses to construct with %s", (_label, policy) => {
    expect(() => new LocalGitSource({ repoDir: ".", base: "HEAD~1", head: "HEAD", checks: "passed", policy: policy as unknown as RepoPolicy, harnessStandards: HARNESS })).toThrow();
  });
});

describe("syntheticCiEvidence()", () => {
  test.each(["passed", "failed", "incomplete"] as const)("%s produces that verification state", (state) => {
    const verification = computeVerification({
      ci: syntheticCiEvidence(state, EXAMPLE_POLICY, { repoId: 0, prNumber: 0, headSha: "a".repeat(40), headRef: "HEAD", defaultBranch: "HEAD~1" }),
      changedFiles: ["src/a.ts"],
      workflowText: ["jobs:", ...EXAMPLE_POLICY.requiredChecks.flatMap((c, i) => [`  job-${i}:`, `    name: ${c.name}`])].join("\n"),
      changedFilesComplete: true,
      policy: EXAMPLE_POLICY,
      missingLivingDocs: [],
      uncoveredDiffPaths: [],
      ciPinProblems: [],
    });
    expect(verification.state).toBe(state);
  });
});

describe("linkedIssueNumbers()", () => {
  test.each([
    ["Closes #98. Closes #116. Closes #118.", [98, 116, 118]],
    ["fixes #4, Resolved: #5 and closed #4 again", [4, 5]],
    ["Refs #122, refs #123", []],
    ["closes#7", []],
    ["Closes #1 Closes #2 Closes #3 Closes #4", [1, 2, 3]],
    ["", []],
  ] as const)("%p", (body, expected) => {
    expect(linkedIssueNumbers(body)).toEqual([...expected]);
  });
});

describe("selectHeadFiles()", () => {
  test("keeps an installer-sized file of 90 KB whole", () => {
    const content = "q".repeat(90_000);
    const result = selectHeadFiles([{ path: "install.ps1", content }]);
    expect(result.headFiles).toEqual([{ path: "install.ps1", content }]);
    expect(result.omittedFiles).toEqual([]);
  });

  test("drops a file over the per-file cap, a file with a NUL byte, and files past the total cap", () => {
    const chunk = "y".repeat(55_000);
    const result = selectHeadFiles([
      { path: "too-big", content: "z".repeat(MAX_HEAD_FILE_BYTES + 1) },
      { path: "binary", content: "a\u0000b" },
      { path: "1", content: chunk },
      { path: "2", content: chunk },
      { path: "3", content: chunk },
      { path: "4", content: chunk },
      { path: "5", content: chunk },
    ]);
    expect(result.headFiles.map((f) => f.path)).toEqual(["1", "2", "3", "4"]);
    expect(result.omittedFiles).toEqual(["too-big", "binary", "5"]);
  });
});
