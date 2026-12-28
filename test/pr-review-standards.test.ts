// Tests for tools/pr-review/standards.ts. The property: every review is held to the reviewer's own
// harness standards, read from its own checkout, and a missing or blank one stops the run rather
// than handing the model a shorter standard with no signal.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HARNESS_STANDARDS_PATHS, loadHarnessStandards } from "../tools/pr-review/standards";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// A root holding every harness standards file, with `overrides` replacing or (null) leaving out one.
function rootWith(overrides: Record<string, string | null> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "pr-review-standards-"));
  dirs.push(root);
  for (const path of HARNESS_STANDARDS_PATHS) {
    const content = path in overrides ? overrides[path]! : `TEXT OF ${path}`;
    if (content === null) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("loadHarnessStandards()", () => {
  test("loads the four harness standards files from this checkout, and not CONTRIBUTING.md", () => {
    const files = loadHarnessStandards();
    expect(files.map((file) => file.path)).toEqual([
      "core/claude/templates/guardrails.template.md",
      "core/claude/rules/fix-quality.md",
      "account/claude/rules/bounded-review.md",
      "account/claude/rules/security.md",
    ]);
    for (const file of files) expect(file.content.trim().length).toBeGreaterThan(0);
  });

  test("reads each file's text under the given root", () => {
    expect(loadHarnessStandards(rootWith())).toEqual(HARNESS_STANDARDS_PATHS.map((path) => ({ path, content: `TEXT OF ${path}` })));
  });

  test.each(HARNESS_STANDARDS_PATHS.flatMap((path) => [[path, "missing", null], [path, "empty", ""], [path, "whitespace only", " \n\t"]] as const))(
    "throws when %s is %s",
    (path, _label, content) => {
      expect(() => loadHarnessStandards(rootWith({ [path]: content }))).toThrow("harness standards");
    },
  );

  // The root is the operator's checkout path, which holds the workstation username.
  test("the error does not carry the root's path", () => {
    const root = rootWith({ [HARNESS_STANDARDS_PATHS[0]]: null });
    let message = "";
    try {
      loadHarnessStandards(root);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(HARNESS_STANDARDS_PATHS[0]);
    expect(message).not.toContain(root);
  });
});
