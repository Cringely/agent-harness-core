// Tests for tools/pr-review/diff-coverage.ts. What matters: a changed file the diff never showed is
// always reported, whatever names the pull request's author gave the files it did show, and so is a
// file whose section was cut short or shows other line counts than the listing gives. The strings
// below are git's own output. test/pr-review-local-source.test.ts runs the same names through a real
// git.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffHeaderPaths, uncoveredDiffPaths } from "../tools/pr-review/diff-coverage";

const lines = (...parts: string[]) => `${parts.join("\n")}\n`;
// What follows a modified file's header.
const BODY = lines("index 1111111..2222222 100644", "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-old", "+new");
const modified = (path: string) => `diff --git a/${path} b/${path}\n${BODY}`;
const renamed = (header: string, from: string, to: string) =>
  lines(`diff --git ${header}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`);

// One entry of the changed-file listing.
const listed = (added: unknown, deleted: unknown, ...names: string[]) => ({ names, added, deleted, removed: false });
const listedRemoved = (added: unknown, deleted: unknown, ...names: string[]) => ({ ...listed(added, deleted, ...names), removed: true });

const DIFF_AB = modified("a.ts") + modified("b.ts");
const RENAME_DIFF = renamed("a/old.md b/new.md", "old.md", "new.md") + modified("z.ts");

describe("uncoveredDiffPaths()", () => {
  test("every changed path with a header is covered", () => expect(uncoveredDiffPaths(DIFF_AB, [listed(1, 1, "a.ts"), listed(1, 1, "b.ts")])).toEqual([]));
  test("a changed path with no header is uncovered", () => expect(uncoveredDiffPaths(DIFF_AB, [listed(1, 1, "a.ts"), listed(1, 1, "c.ts")])).toEqual(["c.ts"]));
  test("a renamed file's previous path is covered by its rename header", () => expect(uncoveredDiffPaths(RENAME_DIFF, [listed(0, 0, "new.md", "old.md")])).toEqual([]));
  test("a quoted path with a space and an escaped quote is covered", () => {
    const diff = lines(String.raw`diff --git "a/x y\"z.md" "b/x y\"z.md"`, "old mode 100644", "new mode 100755") + modified("z.ts");
    expect(uncoveredDiffPaths(diff, [listed(0, 0, 'x y"z.md')])).toEqual([]);
  });
  test("a null diff leaves every changed file uncovered", () => expect(uncoveredDiffPaths(null, [listed(1, 1, "a.ts")])).toEqual(["a.ts"]));
  test("an empty diff leaves every changed file uncovered", () => expect(uncoveredDiffPaths("", [listed(1, 1, "a.ts")])).toEqual(["a.ts"]));

  // C5: the compare diff carried all 305 files where the comparison's JSON stopped at 300.
  describe("the 305-file capture", () => {
    const capture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/pr-review-live/compare-305.json"), "utf8")) as {
      changed_files: string[];
      compare_diff: string;
      compare_json_files_length: number;
    };
    // The capture kept the names only. Its diff adds each file with one line.
    const listing = capture.changed_files.map((name) => listed(1, 0, name));

    test("the 305-file capture's shape is handled as C5 recorded it", () => {
      expect(capture.changed_files.length).toBe(305);
      expect(uncoveredDiffPaths(capture.compare_diff, listing)).toEqual([]);
    });

    test("the same diff cut to the 300 files the JSON lists leaves the other five uncovered", () => {
      const cut = capture.compare_diff.slice(0, capture.compare_diff.indexOf("diff --git a/many/f301.txt "));
      expect(uncoveredDiffPaths(cut, listing)).toEqual(capture.changed_files.slice(capture.compare_json_files_length));
    });
  });
});

describe("a file is covered only by the line counts its listing gives", () => {
  const MODE = lines("diff --git a/x b/x", "old mode 100644", "new mode 100755");
  const INDEX = lines("index 1111111..2222222", "--- a/x", "+++ b/x");
  const HUNK1 = lines("@@ -1,2 +1,2 @@", " same", "-old", "+new");
  const HUNK2 = lines("@@ -9 +9,2 @@ f()", "-old", "+new", "+more");
  const isCovered = (diff: string, added: unknown, deleted: unknown) => uncoveredDiffPaths(diff, [listed(added, deleted, "x")]).length === 0;

  // Every place this diff can be cut, the ends of its hunks and the one before its index line included.
  test("a diff cut anywhere leaves its last file uncovered", () => {
    const start = modified("z.ts").length;
    const diff = modified("z.ts") + MODE + INDEX + HUNK1 + HUNK2;
    const covering = Array.from({ length: diff.length - start }, (_, i) => start + i + 1).filter((end) => isCovered(diff.slice(0, end), 3, 2));
    expect(covering).toEqual([diff.length]);
  });

  test("the added and the deleted count each have to match, and in that order", () => {
    const diff = MODE + INDEX + HUNK1 + HUNK2;
    expect(isCovered(diff, 3, 2)).toBe(true);
    for (const [added, deleted] of [[2, 2], [4, 2], [3, 1], [3, 3], [2, 3], [0, 0]]) expect(isCovered(diff, added, deleted)).toBe(false);
  });

  test("a rename's one pair of counts holds for both of its names", () => {
    const diff = lines("diff --git a/y b/x", "similarity index 90%", "rename from y", "rename to x") + INDEX + HUNK1;
    expect(uncoveredDiffPaths(diff, [listed(1, 1, "x", "y")])).toEqual([]);
    expect(uncoveredDiffPaths(diff, [listed(3, 2, "x", "y")])).toEqual(["x", "y"]);
  });

  test("a type change is counted over its two sections, so one alone does not cover it", () => {
    const deletion = lines("diff --git a/x b/x", "deleted file mode 100644", "index 1111111..0000000", "--- a/x", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-a", "-b");
    const creation = lines("diff --git a/x b/x", "new file mode 120000", "index 0000000..2222222", "--- /dev/null", "+++ b/x", "@@ -0,0 +1 @@", "+c");
    expect(isCovered(deletion + creation, 1, 2)).toBe(true);
    expect(isCovered(creation + deletion, 1, 2)).toBe(true);
    expect(isCovered(deletion, 1, 2)).toBe(false);
    expect(isCovered(creation, 1, 2)).toBe(false);
  });

  test.each([[undefined], [null], [-1], [0.5], [Number.NaN], ["0"]])("a count of %p covers nothing, not even a section with no lines", (count) => {
    const diff = MODE + modified("z.ts");
    expect(isCovered(diff, 0, 0)).toBe(true);
    expect(isCovered(diff, count, 0)).toBe(false);
    expect(isCovered(diff, 0, count)).toBe(false);
  });

  // GitHub lists a binary file with 0 and 0 too, so a count of 0 cannot say that nothing is missing.
  const X = "diff --git a/x b/x";
  const CHANGED = "index 1111111..2222222";
  test.each([
    ["the header alone", X],
    ["a new file with no index line", X, "new file mode 100644"],
    ["an index line with nothing after it", X, `${CHANGED} 100644`],
    ["the same after a mode change", X, "old mode 100644", "new mode 100755", CHANGED],
    ["an edited rename with no index line", "diff --git a/y b/x", "similarity index 90%", "rename from y", "rename to x"],
    ["the same after a mode change", "diff --git a/y b/x", "old mode 100644", "new mode 100755", "similarity index 90%", "rename from y", "rename to x"],
  ])("a file listed with no lines is uncovered when its section does not say why: %s", (_label, ...section) => {
    expect(isCovered(lines(...section) + modified("z.ts"), 0, 0)).toBe(false);
  });

  test.each([
    ["a mode change", X, "old mode 100644", "new mode 100755"],
    ["a pure rename", "diff --git a/y b/x", "similarity index 100%", "rename from y", "rename to x"],
    ["a new empty file", X, "new file mode 100644", "index 0000000..e69de29"],
    ["a binary file", X, `${CHANGED} 100644`, "Binary files a/x and b/x differ"],
  ])("a file listed with no lines is covered when its section says why: %s", (_label, ...section) => {
    expect(isCovered(lines(...section) + modified("z.ts"), 0, 0)).toBe(true);
    expect(isCovered(lines(...section) + modified("z.ts"), 1, 0)).toBe(false);
  });

  test("a file listed with no lines and removed is covered by the deletion of an empty file", () => {
    const diff = lines(X, "deleted file mode 100644", "index e69de29..0000000") + modified("z.ts");
    expect(uncoveredDiffPaths(diff, [listedRemoved(0, 0, "x")])).toEqual([]);
    expect(uncoveredDiffPaths(diff, [listedRemoved(0, 1, "x")])).toEqual(["x"]);
  });
});

const paths = (diff: string) => [...diffHeaderPaths(diff).keys()].sort();

// A section with no content is covered only when another file follows it, so z.ts ends the diffs below
// that hold one.
describe("diffHeaderPaths()", () => {

  test.each([
    ["a binary file", lines("diff --git a/x.png b/x.png", "index 1111111..2222222 100644", "Binary files a/x.png and b/x.png differ"), "x.png"],
    ["a binary patch", lines("diff --git a/x.bin b/x.bin", "index 1111111..2222222 100644", "GIT binary patch", "literal 3", "KcmZQzWMXDvWMKdR01p5H", "", "literal 0", "HcmV?d00001", ""), "x.bin"],
    ["a new empty file", lines("diff --git a/empty b/empty", "new file mode 100644", "index 0000000..e69de29"), "empty"],
    ["a submodule", lines("diff --git a/sub b/sub", "index 1111111..2222222 160000", "--- a/sub", "+++ b/sub", "@@ -1 +1 @@", "-Subproject commit 1", "+Subproject commit 2"), "sub"],
    ["a name with a space", modified("my docs/read me.md"), "my docs/read me.md"],
    ["a name holding ' b/'", modified("foo b/bar"), "foo b/bar"],
    ["an unquoted non-ASCII name", modified("caf\u00e9.md"), "caf\u00e9.md"],
    ["octal escapes", modified("x").replace("a/x b/x", String.raw`"a/caf\303\251.md" "b/caf\303\251.md"`), "caf\u00e9.md"],
    ["an escaped backslash before digits", modified("x").replace("a/x b/x", String.raw`"a/n\\303.md" "b/n\\303.md"`), String.raw`n\303.md`],
  ])("reads %s", (_label, diff, path) => {
    expect(paths(diff + modified("z.ts"))).toEqual([path, "z.ts"]);
  });

  test("reads a mode-only change that another file follows", () => {
    expect(paths(lines("diff --git a/run.sh b/run.sh", "old mode 100644", "new mode 100755") + modified("z.ts"))).toEqual(["run.sh", "z.ts"]);
  });

  test("reads a rename with one quoted side", () => {
    expect(paths(renamed(String.raw`a/old.md "b/caf\303\251.md"`, "old.md", String.raw`"caf\303\251.md"`) + modified("z.ts"))).toEqual(["caf\u00e9.md", "old.md", "z.ts"]);
  });

  // The author writes the content, so a header quoted in it is no header. A carriage return and the
  // Unicode line separator end a line for a regular expression, but not for git.
  test.each([
    ["added", "@@ -9,0 +9 @@", "+diff --git a/hidden.ts b/hidden.ts"],
    ["removed", "@@ -9 +8,0 @@", "-diff --git a/hidden.ts b/hidden.ts"],
    ["context", "@@ -9 +9 @@", " diff --git a/hidden.ts b/hidden.ts"],
    ["rename", "@@ -9,0 +9 @@", "+rename from hidden.ts"],
    ["after a carriage return", "@@ -9,0 +9 @@", "+x\rdiff --git a/hidden.ts b/hidden.ts"],
    ["after a line separator", "@@ -9,0 +9 @@", `+x${String.fromCharCode(0x2028)}diff --git a/hidden.ts b/hidden.ts`],
    ["in the function context", "@@ -9,0 +9 @@ diff --git a/hidden.ts b/hidden.ts", "+x"],
  ])("ignores a header inside a hunk: %s", (_label, ...hunk) => {
    expect(paths(modified("a.ts") + lines(...hunk))).toEqual(["a.ts"]);
  });

  test("a newline in a name is escaped, so a name cannot add a header", () => {
    const quoted = String.raw`x\ndiff --git a/hidden.ts b/hidden.ts`;
    const diff = lines(`diff --git "a/${quoted}" "b/${quoted}"`, "new file mode 100644", "index 0000000..e69de29");
    expect(paths(diff + modified("z.ts"))).toEqual(["x\ndiff --git a/hidden.ts b/hidden.ts", "z.ts"]);
  });

  // This rename's header also reads as a plain change to "foo b/bar".
  const AMBIGUOUS = "a/foo b/bar b/foo b/bar";

  test("a rename whose header also reads as another file covers only its own two names", () => {
    const rename = renamed(AMBIGUOUS, "foo", "bar b/foo b/bar");
    expect(paths(rename + modified("z.ts"))).toEqual(["bar b/foo b/bar", "foo", "z.ts"]);
    expect(paths(rename.replace("100%", "90%") + BODY)).toEqual(["bar b/foo b/bar", "foo"]);
  });

  test("the same header cut off before its rename lines covers nothing", () => {
    expect(paths(lines(`diff --git ${AMBIGUOUS}`))).toEqual([]);
    expect(paths(lines(`diff --git ${AMBIGUOUS}`, "old mode 100644", "new mode 100755", "similarity index 100%"))).toEqual([]);
  });

  test.each(["a/one.ts b/two.ts", String.raw`"a/one\t.ts" "b/two\t.ts"`])("a header with two different names and no rename lines covers nothing: %s", (header) => {
    expect(paths(`diff --git ${header}\n${BODY}`)).toEqual([]);
  });

  // git copies from a file the change also edits, and that edit has a header of its own.
  test("a copy covers its destination, not its source", () => {
    const diff = lines("diff --git a/src.ts b/dst.ts", "similarity index 100%", "copy from src.ts", "copy to dst.ts") + modified("z.ts");
    expect(uncoveredDiffPaths(diff, [listed(0, 0, "dst.ts", "src.ts")])).toEqual(["src.ts"]);
  });

  test("a leading byte-order mark stays part of the name", () => {
    const mark = String.fromCharCode(0xfeff);
    const diff = renamed(String.raw`a/old.md "b/\357\273\277x.ts"`, "old.md", String.raw`"\357\273\277x.ts"`);
    expect(paths(diff + modified("z.ts"))).toEqual(["old.md", "z.ts", `${mark}x.ts`]);
  });

  // Every byte that is not UTF-8 decodes to the same replacement character, here and in the listing.
  test("a name that is not UTF-8 is never covered", () => {
    const lost = String.fromCharCode(0xfffd);
    const quoted = lines(String.raw`diff --git "a/\377.ts" "b/\377.ts"`) + BODY;
    expect(uncoveredDiffPaths(quoted + modified(`${lost}.ts`), [listed(1, 1, `${lost}.ts`)])).toEqual([`${lost}.ts`]);
  });

  test.each([
    ["no closing quote", String.raw`"a/x.ts" "b/x.ts`],
    ["an unknown escape", String.raw`"a/\x.ts" "b/\x.ts"`],
    ["no prefixes", "x.ts x.ts"],
    ["swapped prefixes", "b/x.ts a/x.ts"],
    ["nothing", ""],
  ])("a header with %s covers nothing", (_label, header) => {
    expect(paths(`diff --git ${header}\n${BODY}`)).toEqual([]);
  });
});

// Every case is the file's section and then a whole one for z.ts, so only the section's own lines can
// tell.
describe("a section is covered only when it is whole", () => {
  const TOP = ["diff --git a/x b/x", "index 1111111..2222222 100644", "--- a/x", "+++ b/x"];
  const inMiddle = (...section: string[]) => paths(lines(...section) + modified("z.ts"));
  const NO_NEWLINE = "\\ No newline at end of file";

  test.each([
    ["a count of one left out", "@@ -1 +1 @@", "-a", "+b"],
    ["counts written out", "@@ -1,3 +1,3 @@ f()", " a", "-b", "+c", " d"],
    ["a zero old count", "@@ -4,0 +5,2 @@", "+a", "+b"],
    ["a zero new count", "@@ -5,2 +4,0 @@", "-a", "-b"],
    ["two hunks", "@@ -1 +1 @@", "-a", "+b", "@@ -9 +9 @@", "-a", "+b"],
    ["no newline at the end of either side", "@@ -1 +1 @@", "-a", NO_NEWLINE, "+b", NO_NEWLINE],
    ["lines that look like file and hunk headers", "@@ -1,2 +1,2 @@", "--- a/x", "-@@ -1 +1 @@", "+++ b/x", "+@@ -1 +1 @@"],
    ["carriage returns", "@@ -1,2 +1,2 @@ f()\r", "-a\r-b\r", "+c\r+d\r", " \r"],
    ["other line separators", "@@ -1 +1 @@", "-a", `+${[0x0b, 0x0c, 0x85, 0x2028, 0x2029].map((code) => String.fromCharCode(code)).join("-")}`],
  ])("whole: %s", (_label, ...hunks) => {
    expect(inMiddle(...TOP, ...hunks)).toEqual(["x", "z.ts"]);
  });

  test.each([
    ["an old line missing", "@@ -1,2 +1 @@", "-a", "+b"],
    ["a new line missing", "@@ -1 +1,2 @@", "-a", "+b"],
    ["context missing", "@@ -1,2 +1,2 @@", "-a", "+b"],
    ["the first of two hunks short", "@@ -1,2 +1 @@", "-a", "+b", "@@ -9 +9 @@", "-a", "+b"],
    ["the second of two hunks short", "@@ -1 +1 @@", "-a", "+b", "@@ -9 +9,2 @@", "-a", "+b"],
    ["more lines than the header counts", "@@ -1 +1 @@", "-a", "+b", "+c"],
    ["more lines on one side, fewer on the other", "@@ -1,2 +1 @@", "-a", "+b", "+c"],
    ["a hunk header and nothing else", "@@ -1 +1 @@"],
    ["a hunk header that does not parse", "@@ -1 +x @@", "-a", "+b"],
    ["a hunk header cut before its end", "@@ -1 +1"],
    ["a line git does not write", "@@ -1 +1 @@", "?a"],
    ["an empty line", "@@ -1 +1 @@", ""],
    ["a carriage return in place of a newline", "@@ -1 +1,2 @@", "-a", "+b\r+c"],
  ])("not whole: %s", (_label, ...hunks) => {
    expect(inMiddle(...TOP, ...hunks)).toEqual(["z.ts"]);
  });

  test.each([
    ["the header alone", "diff --git a/x b/x"],
    ["an index line with no content", "diff --git a/x b/x", "index 1111111..2222222 100644"],
    ["file lines with no hunk", ...TOP],
    ["a new file that is not empty", "diff --git a/x b/x", "new file mode 100644", "index 0000000..2222222"],
    ["a new file with no index line", "diff --git a/x b/x", "new file mode 100644"],
    ["a deleted file that was not empty", "diff --git a/x b/x", "deleted file mode 100644", "index 1111111..0000000"],
    ["a file made empty", "diff --git a/x b/x", "index 1111111..e69de29 100644"],
    ["an edited rename with no index line", "diff --git a/y b/x", "similarity index 90%", "rename from y", "rename to x"],
    ["the same with a mode change", "diff --git a/y b/x", "old mode 100644", "new mode 100755", "similarity index 90%", "rename from y", "rename to x"],
    ["a binary patch without its second half", "diff --git a/x b/x", "index 1111111..2222222 100644", "GIT binary patch", "literal 3", "KcmZQzWMXDvWMKdR01p5H", ""],
  ])("content is due and missing: %s", (_label, ...section) => {
    expect(inMiddle(...section)).toEqual(["z.ts"]);
  });

  test.each([
    ["a deleted empty file", "diff --git a/x b/x", "deleted file mode 100644", "index e69de29..0000000"],
    ["an empty file with full object names", "diff --git a/x b/x", "new file mode 100644", `index ${"0".repeat(40)}..e69de29bb2d1d6434b8b29ae775ad8c2e48c5391`],
    ["a new binary file", "diff --git a/x b/x", "new file mode 100644", "index 0000000..2222222", "Binary files /dev/null and b/x differ"],
  ])("no hunk is due: %s", (_label, ...section) => {
    expect(inMiddle(...section)).toEqual(["x", "z.ts"]);
  });

  // A type change is a deletion and a creation under the same header.
  test("one section cut short leaves the file uncovered, whatever its other section shows", () => {
    const deletion = lines("diff --git a/x b/x", "deleted file mode 100644", "index 1111111..0000000", "--- a/x", "+++ /dev/null", "@@ -1 +0,0 @@", "-a");
    const creation = lines("diff --git a/x b/x", "new file mode 120000", "index 0000000..2222222", "--- /dev/null", "+++ b/x", "@@ -0,0 +1 @@", "+b", NO_NEWLINE);
    expect(paths(deletion + creation)).toEqual(["x"]);
    expect(paths(deletion + creation.replace("+b\n", ""))).toEqual([]);
    expect(paths(deletion.replace("-a\n", "") + creation)).toEqual([]);
  });
});

// A cut takes the end of a diff, so its last section can be the start of a longer one. Every case ends
// a diff in one shape and cuts it at every byte.
describe("a diff cut at any byte leaves a file uncovered", () => {
  const X = "diff --git a/x b/x";
  const RENAMED = "diff --git a/y b/x";
  const MOVE = ["rename from y", "rename to x"];
  const MODES = ["old mode 100644", "new mode 100755"];
  const INDEX = "index 1111111..2222222 100644";
  const BINARY = "Binary files a/x and b/x differ";
  const RENAMED_BINARY = "Binary files a/y and b/x differ";
  const NO_NEWLINE = "\\ No newline at end of file";
  const OLD_LINK = [X, "deleted file mode 120000", "index 1111111..0000000", "--- a/x", "+++ /dev/null", "@@ -1 +0,0 @@", "-t", NO_NEWLINE];
  const OLD_BINARY = [X, "deleted file mode 100644", "index 1111111..0000000", "Binary files a/x and /dev/null differ"];
  const NEW_LINK = [X, "new file mode 120000", "index 0000000..2222222", "--- /dev/null", "+++ b/x", "@@ -0,0 +1 @@", "+t"];
  const NEW_BINARY = ["index 0000000..2222222", "Binary files /dev/null and b/x differ"];

  // Before the last file, a.ts. Its section is whole at every cut past it.
  const BEFORE = modified("a.ts");
  const file = listed(0, 0, "x");
  const edited = listed(1, 1, "x");

  // The lengths of the last file's sections at which nothing is uncovered, the whole one included.
  const covering = (section: string, last: ReturnType<typeof listed>) => {
    const bytes = Buffer.from(BEFORE + section);
    const all = Array.from({ length: bytes.length + 1 }, (_, end) => end).filter(
      (end) => uncoveredDiffPaths(bytes.subarray(0, end).toString("utf8"), [listed(1, 1, "a.ts"), last]).length === 0,
    );
    return all.map((end) => end - BEFORE.length);
  };

  test.each([
    ["an edit", edited, [X, INDEX, "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-old", "+n\u00e9w"]],
    ["an edit in two hunks", listed(1, 1, "x"), [X, INDEX, "--- a/x", "+++ b/x", "@@ -1 +0,0 @@", "-old", "@@ -9,0 +9 @@", "+new"]],
    ["an edit and a mode change", edited, [X, ...MODES, "index 1111111..2222222", "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-old", "+new"]],
    ["a binary file", file, [X, INDEX, BINARY]],
    ["a binary file and a mode change", file, [X, ...MODES, "index 1111111..2222222", BINARY]],
    ["a binary patch", file, [X, INDEX, "GIT binary patch", "literal 3", "KcmZQzWMXDvWMKdR01p5H", "", "literal 0", "HcmV?d00001", ""]],
    ["a new binary file", file, [X, "new file mode 100644", ...NEW_BINARY]],
    ["a new binary file whose short object name is the empty file's", file, [X, "new file mode 100644", "index 0000000..e69de29", "Binary files /dev/null and b/x differ"]],
    ["a removed file", listedRemoved(0, 1, "x"), [X, "deleted file mode 100644", "index 1111111..0000000", "--- a/x", "+++ /dev/null", "@@ -1 +0,0 @@", "-old"]],
    ["a removed binary file", listedRemoved(0, 0, "x"), OLD_BINARY],
    ["a removed binary file whose short object name is the empty file's", listedRemoved(0, 0, "x"), [X, "deleted file mode 100644", "index e69de29..0000000", "Binary files a/x and /dev/null differ"]],
    // Git calls a rename 100% similar when the same blocks are in another order.
    ["a binary rename git calls 100% similar", listed(0, 0, "x", "y"), [RENAMED, "similarity index 100%", ...MOVE, INDEX, RENAMED_BINARY]],
    ["an edited rename", listed(1, 1, "x", "y"), [RENAMED, "similarity index 90%", ...MOVE, INDEX, "--- a/y", "+++ b/x", "@@ -1 +1 @@", "-old", "+new"]],
    ["an edited binary rename", listed(0, 0, "x", "y"), [RENAMED, "similarity index 90%", ...MOVE, INDEX, RENAMED_BINARY]],
    ["a link made a binary file", listed(0, 1, "x"), [...OLD_LINK, X, "new file mode 100644", ...NEW_BINARY]],
    ["an empty file made a binary link", file, [X, "deleted file mode 100644", "index e69de29..0000000", X, "new file mode 120000", ...NEW_BINARY]],
    ["a binary file made a link", listed(1, 0, "x"), [...OLD_BINARY, ...NEW_LINK]],
    // The header of the creation can also be read as a rename until its index line.
    ["the same for a name holding ' b/'", listed(0, 0, "x b/x"), [
      "diff --git a/x b/x b/x b/x", "deleted file mode 100644", "index 1111111..0000000", "Binary files a/x b/x and /dev/null differ",
      "diff --git a/x b/x b/x b/x", "new file mode 120000", "index 0000000..2222222", "Binary files /dev/null and b/x b/x differ",
    ]],
  ])("ending in %s", (_label, last, section) => {
    const text = lines(...section);
    expect(covering(text, last)).toEqual([Buffer.byteLength(text)]);
  });

  // The accepted cost: a whole diff that ends this way holds the same bytes as a cut one. With another
  // file after it, nothing can be missing.
  test.each([
    ["a mode change alone", file, [X, ...MODES]],
    ["a pure rename", listed(0, 0, "x", "y"), [RENAMED, "similarity index 100%", ...MOVE]],
    ["a pure rename and a mode change", listed(0, 0, "x", "y"), [RENAMED, ...MODES, "similarity index 100%", ...MOVE]],
    ["a pure copy", file, [RENAMED, "similarity index 100%", "copy from y", "copy to x"]],
    ["a new empty file", file, [X, "new file mode 100644", "index 0000000..e69de29"]],
    ["a removed empty file", listedRemoved(0, 0, "x"), [X, "deleted file mode 100644", "index e69de29..0000000"]],
    ["a link made an empty file", listed(0, 1, "x"), [...OLD_LINK, X, "new file mode 100644", "index 0000000..e69de29"]],
    ["a binary file made an empty link", file, [...OLD_BINARY, X, "new file mode 120000", "index 0000000..e69de29"]],
  ])("%s is uncovered when it ends the diff, whole or not", (_label, last, section) => {
    expect(covering(lines(...section), last)).toEqual([]);
    expect(uncoveredDiffPaths(lines(...section) + modified("z.ts"), [last])).toEqual([]);
  });

  test("a deletion covers its file only when the listing calls it removed", () => {
    for (const deletion of [OLD_BINARY, OLD_LINK]) {
      const deleted = deletion === OLD_LINK ? 1 : 0;
      expect(uncoveredDiffPaths(lines(...deletion), [listedRemoved(0, deleted, "x")])).toEqual([]);
      expect(uncoveredDiffPaths(lines(...deletion), [listed(0, deleted, "x")])).toEqual(["x"]);
      expect(uncoveredDiffPaths(lines(...deletion), [{ names: ["x"], added: 0, deleted }] as never)).toEqual(["x"]);
    }
  });

  // What the opening comment of diff-coverage.ts says still passes. The start is all a whole diff has.
  test("except one cut: the note that the last line has no newline", () => {
    const start = lines(X, INDEX, "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-old", "+new");
    const whole = start + lines(NO_NEWLINE);
    expect(covering(whole, edited)).toEqual([start.length, whole.length]);
  });
});
