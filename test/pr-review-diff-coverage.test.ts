// Tests for tools/pr-review/diff-coverage.ts. What matters: a changed file the diff never showed is
// always reported, whatever names the pull request's author gave the files it did show. The strings
// below are git's own output for those names. test/pr-review-local-source.test.ts runs the same names
// through a real git.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffHeaderPaths, uncoveredDiffPaths } from "../tools/pr-review/diff-coverage";

const lines = (...parts: string[]) => `${parts.join("\n")}\n`;
const modified = (path: string) =>
  lines(`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", "-old", "+new");
const renamed = (header: string, from: string, to: string) =>
  lines(`diff --git ${header}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`);

const DIFF_AB = modified("a.ts") + modified("b.ts");
const RENAME_DIFF = renamed("a/old.md b/new.md", "old.md", "new.md");

describe("uncoveredDiffPaths()", () => {
  test("every changed path with a header is covered", () => expect(uncoveredDiffPaths(DIFF_AB, ["a.ts", "b.ts"])).toEqual([]));
  test("a changed path with no header is uncovered", () => expect(uncoveredDiffPaths(DIFF_AB, ["a.ts", "c.ts"])).toEqual(["c.ts"]));
  test("a renamed file's previous path is covered by its rename header", () => expect(uncoveredDiffPaths(RENAME_DIFF, ["new.md", "old.md"])).toEqual([]));
  test("a quoted path with a space and an escaped quote is covered", () => {
    const diff = lines(String.raw`diff --git "a/x y\"z.md" "b/x y\"z.md"`, "old mode 100644", "new mode 100755");
    expect(uncoveredDiffPaths(diff, ['x y"z.md'])).toEqual([]);
  });
  test("a null diff leaves every changed file uncovered", () => expect(uncoveredDiffPaths(null, ["a.ts"])).toEqual(["a.ts"]));
  test("an empty diff leaves every changed file uncovered", () => expect(uncoveredDiffPaths("", ["a.ts"])).toEqual(["a.ts"]));

  // C5: the compare diff carried all 305 files where the comparison's JSON stopped at 300.
  describe("the 305-file capture", () => {
    const capture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/pr-review-live/compare-305.json"), "utf8")) as {
      changed_files: string[];
      compare_diff: string;
      compare_json_files_length: number;
    };

    test("the 305-file capture's shape is handled as C5 recorded it", () => {
      expect(capture.changed_files.length).toBe(305);
      expect(uncoveredDiffPaths(capture.compare_diff, capture.changed_files)).toEqual([]);
    });

    test("the same diff cut to the 300 files the JSON lists leaves the other five uncovered", () => {
      const cut = capture.compare_diff.slice(0, capture.compare_diff.indexOf("diff --git a/many/f301.txt "));
      expect(uncoveredDiffPaths(cut, capture.changed_files)).toEqual(capture.changed_files.slice(capture.compare_json_files_length));
    });
  });
});

describe("diffHeaderPaths()", () => {
  const paths = (diff: string) => [...diffHeaderPaths(diff)].sort();

  test.each([
    ["a binary file", lines("diff --git a/x.png b/x.png", "index 1111111..2222222 100644", "Binary files a/x.png and b/x.png differ"), "x.png"],
    ["a binary patch", lines("diff --git a/x.bin b/x.bin", "index 1111111..2222222 100644", "GIT binary patch", "literal 3", "KcmZQzWMXDvWMKdR01p5H", "", "literal 0", "HcmV?d00001", ""), "x.bin"],
    ["a mode-only change", lines("diff --git a/run.sh b/run.sh", "old mode 100644", "new mode 100755"), "run.sh"],
    ["a new empty file", lines("diff --git a/empty b/empty", "new file mode 100644", "index 0000000..e69de29"), "empty"],
    ["a submodule", lines("diff --git a/sub b/sub", "index 1111111..2222222 160000", "--- a/sub", "+++ b/sub", "@@ -1 +1 @@", "-Subproject commit 1", "+Subproject commit 2"), "sub"],
    ["a name with a space", modified("my docs/read me.md"), "my docs/read me.md"],
    ["a name holding ' b/'", modified("foo b/bar"), "foo b/bar"],
    ["an unquoted non-ASCII name", modified("caf\u00e9.md"), "caf\u00e9.md"],
    ["octal escapes", modified("x").replace("a/x b/x", String.raw`"a/caf\303\251.md" "b/caf\303\251.md"`), "caf\u00e9.md"],
    ["an escaped backslash before digits", modified("x").replace("a/x b/x", String.raw`"a/n\\303.md" "b/n\\303.md"`), String.raw`n\303.md`],
  ])("reads %s", (_label, diff, path) => {
    expect(paths(diff)).toEqual([path]);
  });

  test("reads a rename with one quoted side", () => {
    expect(paths(renamed(String.raw`a/old.md "b/caf\303\251.md"`, "old.md", String.raw`"caf\303\251.md"`))).toEqual(["caf\u00e9.md", "old.md"]);
  });

  // The author writes the content, so a header quoted in it is no header. A carriage return and the
  // Unicode line separator end a line for a regular expression, but not for git.
  test.each([
    ["added", "+diff --git a/hidden.ts b/hidden.ts"],
    ["removed", "-diff --git a/hidden.ts b/hidden.ts"],
    ["context", " diff --git a/hidden.ts b/hidden.ts"],
    ["rename", "+rename from hidden.ts"],
    ["after a carriage return", "+x\rdiff --git a/hidden.ts b/hidden.ts"],
    ["after a line separator", `+x${String.fromCharCode(0x2028)}diff --git a/hidden.ts b/hidden.ts`],
    ["in the function context", "@@ -1 +1 @@ diff --git a/hidden.ts b/hidden.ts"],
  ])("ignores a header inside a hunk: %s", (_label, line) => {
    expect(paths(`${modified("a.ts")}${line}\n`)).toEqual(["a.ts"]);
  });

  test("a newline in a name is escaped, so a name cannot add a header", () => {
    const quoted = String.raw`x\ndiff --git a/hidden.ts b/hidden.ts`;
    const diff = lines(`diff --git "a/${quoted}" "b/${quoted}"`, "new file mode 100644", "index 0000000..e69de29");
    expect(paths(diff)).toEqual(["x\ndiff --git a/hidden.ts b/hidden.ts"]);
  });

  // This rename's header also reads as a plain change to "foo b/bar".
  const AMBIGUOUS = "a/foo b/bar b/foo b/bar";

  test("a rename whose header also reads as another file covers only its own two names", () => {
    const rename = renamed(AMBIGUOUS, "foo", "bar b/foo b/bar");
    expect(paths(rename)).toEqual(["bar b/foo b/bar", "foo"]);
    expect(paths(`${rename}index 1111111..2222222 100644\n`)).toEqual(["bar b/foo b/bar", "foo"]);
  });

  test("the same header cut off before its rename lines covers nothing", () => {
    expect(paths(lines(`diff --git ${AMBIGUOUS}`))).toEqual([]);
    expect(paths(lines(`diff --git ${AMBIGUOUS}`, "old mode 100644", "new mode 100755", "similarity index 100%"))).toEqual([]);
  });

  test.each(["a/one.ts b/two.ts", String.raw`"a/one\t.ts" "b/two\t.ts"`])("a header with two different names and no rename lines covers nothing: %s", (header) => {
    expect(paths(lines(`diff --git ${header}`, "index 1111111..2222222 100644"))).toEqual([]);
  });

  // git copies from a file the change also edits, and that edit has a header of its own.
  test("a copy covers its destination, not its source", () => {
    const diff = lines("diff --git a/src.ts b/dst.ts", "similarity index 100%", "copy from src.ts", "copy to dst.ts");
    expect(uncoveredDiffPaths(diff, ["dst.ts", "src.ts"])).toEqual(["src.ts"]);
  });

  test("a leading byte-order mark stays part of the name", () => {
    const mark = String.fromCharCode(0xfeff);
    const diff = renamed(String.raw`a/old.md "b/\357\273\277x.ts"`, "old.md", String.raw`"\357\273\277x.ts"`);
    expect(paths(diff)).toEqual(["old.md", `${mark}x.ts`]);
  });

  // Every byte that is not UTF-8 decodes to the same replacement character, here and in the listing.
  test("a name that is not UTF-8 is never covered", () => {
    const lost = String.fromCharCode(0xfffd);
    const quoted = lines(String.raw`diff --git "a/\377.ts" "b/\377.ts"`, "index 1111111..2222222 100644");
    expect(uncoveredDiffPaths(quoted + modified(`${lost}.ts`), [`${lost}.ts`])).toEqual([`${lost}.ts`]);
  });

  test.each([
    ["no closing quote", String.raw`"a/x.ts" "b/x.ts`],
    ["an unknown escape", String.raw`"a/\x.ts" "b/\x.ts"`],
    ["no prefixes", "x.ts x.ts"],
    ["swapped prefixes", "b/x.ts a/x.ts"],
    ["nothing", ""],
  ])("a header with %s covers nothing", (_label, header) => {
    expect(paths(lines(`diff --git ${header}`, "index 1111111..2222222 100644"))).toEqual([]);
  });
});
