// Tests for tools/pr-review/repo-policy.ts: the field rules a repository's review policy is held to
// (#318, #349). test/pr-review-hub-config.test.ts covers the file they are read from.

import { describe, expect, test } from "bun:test";
import { extraWorkflowPaths, repoPathProblem, workflowPathProblem } from "../tools/pr-review/repo-policy";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

describe("workflowPathProblem()", () => {
  test.each([".github/workflows/test.yml", ".github/workflows/ci.yaml"])("accepts %p", (path) => {
    expect(workflowPathProblem(path)).toBeNull();
  });

  const nul = String.fromCharCode(0);
  const lf = String.fromCharCode(10);
  test.each([
    ["undefined", undefined],
    ["a number", 7],
    ["empty", ""],
    ["a leading slash", "/.github/workflows/ci.yml"],
    ["a trailing slash", ".github/workflows/"],
    ["an empty segment", ".github//workflows/ci.yml"],
    ["a dot segment", ".github/workflows/./ci.yml"],
    ["a dot-dot segment", ".github/workflows/../../ci.yml"],
    ["a backslash", ".github/workflows/x" + String.fromCharCode(92) + "ci.yml"],
    ["a NUL", `.github/workflows/c${nul}i.yml`],
    ["a newline", `.github/workflows/c${lf}i.yml`],
    ["outside .github/workflows", ".circleci/config.yml"],
    ["a nested directory", ".github/workflows/sub/ci.yml"],
    ["a non-YAML suffix", ".github/workflows/ci.json"],
    ["over 200 characters", `.github/workflows/${"a".repeat(200)}.yml`],
  ])("rejects %s", (_label, path) => {
    expect(workflowPathProblem(path)).not.toBeNull();
  });
});

describe("repoPathProblem()", () => {
  const FILE = { dirPrefix: false };
  const PREFIX = { dirPrefix: true };

  test.each(["README.md", "tools/pr-review/README.md", ".githooks", "a".repeat(200)])("accepts %p either way", (path) => {
    expect(repoPathProblem(path, FILE)).toBeNull();
    expect(repoPathProblem(path, PREFIX)).toBeNull();
  });

  test("a trailing slash names a directory, which only a prefix may be", () => {
    expect(repoPathProblem("scripts/", PREFIX)).toBeNull();
    expect(repoPathProblem("scripts/", FILE)).toBe("must name a file, not a directory");
  });

  test.each([
    ["undefined", undefined],
    ["a number", 7],
    ["empty", ""],
    ["only a slash", "/"],
    ["a leading slash", "/etc/x"],
    ["two trailing slashes", "scripts//"],
    ["an empty segment", "src//x"],
    ["a dot segment", "./x"],
    ["a dot-dot segment", "src/../x"],
    ["a backslash", "src" + String.fromCharCode(92) + "x"],
    ["a tab", `sr${String.fromCharCode(9)}c`],
    ["a zero-width space", `sr${String.fromCharCode(0x200b)}c`],
    ["over 200 characters", "a".repeat(201)],
  ])("rejects %s either way", (_label, path) => {
    expect(repoPathProblem(path, FILE)).not.toBeNull();
    expect(repoPathProblem(path, PREFIX)).not.toBeNull();
  });
});

describe("extraWorkflowPaths()", () => {
  test("lists each distinct per-check workflow other than ciWorkflowPath, once", () => {
    const check = (name: string, workflowPath?: string) => ({ name, appSlug: "github-actions", ...(workflowPath === undefined ? {} : { workflowPath }) });
    const requiredChecks = [
      check("build"),
      check("a", ".github/workflows/x.yml"),
      check("b", ".github/workflows/x.yml"),
      check("c", ".github/workflows/y.yml"),
      check("d", EXAMPLE_POLICY.ciWorkflowPath),
    ];
    expect(extraWorkflowPaths({ ...EXAMPLE_POLICY, requiredChecks })).toEqual([".github/workflows/x.yml", ".github/workflows/y.yml"]);
    expect(extraWorkflowPaths(EXAMPLE_POLICY)).toEqual([]);
  });
});
