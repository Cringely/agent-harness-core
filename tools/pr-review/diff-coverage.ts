// Which changed files the diff under review never showed. Capture C5 (acceptance/live-captures.md) read
// a complete compare diff at 305 files and did not look for the size at which it stops being
// complete, so it is checked against the changed-file listing. This finds a file with no header, a
// file whose section holds less than its own lines announce, and a file whose sections do not add and
// delete as many lines as the listing says.
//
// Covered does not mean the content was shown: for a binary file git writes only that it differs.
//
// A cut takes the end of a diff, so what is left can be the start of a longer section. Where the counts
// cannot tell, because the listing gives a binary or an empty file 0 and 0, the file is uncovered:
// - One whose section ends the diff before any content. A mode change can be the start of a binary
//   change. So can a rename git calls 100% similar, which it does when the same blocks are in another
//   order, and an empty file, whose short object name a binary file can share.
// - One the diff only deletes when the listing does not call it removed, which is the first half of a
//   type change.
// The cost is a whole diff that ends in a mode change, a pure rename or an empty file, which withholds
// approval. Of the 1,054 commits on this repository's branches that change a file, one ends that way,
// in an empty file (counted 2026-12-27).
//
// One cut still passes, the one before the note that a file's last line has no newline. The whole diff
// it looks like is any that ends in a changed line.
//
// GitHub's listing and its compare diff gave the same counts for all 1,515 files of this repository's
// latest 200 pull requests (read 2026-12-28, added, modified and removed files only). Neither a rename
// nor a type change was among them. Where the two differ in a whole diff the file is uncovered, which
// withholds and never approves.
//
// The pull request's author chooses every file name and every line of content, so a header is
// trusted only where git alone could have written it, and a name that could stand for two files
// covers neither.

const HEADER = "diff --git ";
const QUOTED = String.raw`"((?:[^"\\]|\\(?:[abfnrtv"\\]|[0-3][0-7]{2}))*)"`;
const QUOTED_NAME = new RegExp(`^${QUOTED}$`);
const QUOTED_PAIR = new RegExp(`^${QUOTED} ${QUOTED}$`);
const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
// What any byte that is not UTF-8 decodes to, in the diff and in the listing alike.
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

// Git quotes a name in C style when it holds a quote, a backslash or a control character, and by
// default when it holds a byte outside ASCII, which it writes in octal. A name with a newline in it
// is therefore still one line. The octal digits are bytes, so they are joined before decoding.
function unescapeName(text: string): string {
  const bytes: Buffer[] = [];
  for (const [plain, escape] of text.matchAll(/\\([0-7]{3}|.)|[^\\]+/g)) {
    bytes.push(escape === undefined ? Buffer.from(plain, "utf8") : Buffer.of(ESCAPES[escape] ?? Number.parseInt(escape, 8)));
  }
  return Buffer.concat(bytes).toString("utf8");
}

// The name on a "rename from", "rename to" or "copy to" line, which carries no a/ or b/ prefix. Git
// always quotes a name that starts with a quote.
function lineName(text: string): string | null {
  if (!text.startsWith('"')) return text;
  const quoted = QUOTED_NAME.exec(text)?.[1];
  return quoted === undefined ? null : unescapeName(quoted);
}

// The one name in a header whose two sides are the same file, or null. Git does not quote a space, so
// an unquoted header has no separator to split on. Both sides being equal fixes the split at the
// middle. One reading of it is left: a rename can spell the same text when the name read here holds
// " b/". Git writes a section's index line after its rename lines, so an index line in a section with
// no rename lines rules that out. Without one the section may have been cut short.
function sameFileName(header: string, hasIndexLine: boolean): string | null {
  const quoted = QUOTED_PAIR.exec(header);
  if (quoted !== null) {
    const name = unescapeName(quoted[1]!).slice("a/".length);
    return unescapeName(quoted[1]!) === `a/${name}` && unescapeName(quoted[2]!) === `b/${name}` ? name : null;
  }
  const name = header.slice("a/".length, (header.length - 1) / 2);
  if (header !== `a/${name} b/${name}`) return null;
  return name.includes(" b/") && !hasIndexLine ? null : name;
}

// A count left out means 1. The text after the second @@ is a line of the file.
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/s;
// The last header line of a section with no content, which the start of a longer section can end with too.
const BEFORE_CONTENT = /^(?:new mode|rename to|copy to|index) /;
// An empty file added or deleted, by the object name git gives empty content.
const EMPTY_FILE = /^index (?:0+\.\.e69de29[0-9a-f]*|e69de29[0-9a-f]*\.\.0+)$/;

interface LineCounts {
  added: number;
  deleted: number;
}

// The lines a section adds and deletes, or null when the lines after its header do not hold all the
// content they announce. The listing cannot stand in for that: it gives a binary file 0 and 0, and it
// does not count context.
function sectionCounts(lines: readonly string[]): LineCounts | null {
  const counted = { added: 0, deleted: 0 };
  const noLinesIf = (whole: boolean) => (whole ? counted : null);
  const indexAt = lines.findIndex((line) => line.startsWith("index "));
  if (indexAt === -1) {
    // Git leaves the index line out only when the content is the same on both sides.
    const similarity = lines.find((line) => line.startsWith("similarity index "));
    return noLinesIf(similarity === undefined ? lines.some((line) => line.startsWith("new mode ")) : similarity === "similarity index 100%");
  }
  const content = lines.slice(indexAt + 1);
  if (content.length === 0) return noLinesIf(EMPTY_FILE.test(lines[indexAt]!));
  if (/^Binary files .* differ$/s.test(content[0]!)) return counted;
  // The new content and then the old, each closed by an empty line.
  if (content[0] === "GIT binary patch") return noLinesIf(content.at(-1) === "" && content.filter((line) => line === "").length === 2);

  // The first two lines name the file.
  const hunks = content.slice(2);
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of hunks) {
    // "\ No newline at end of file", which no count includes.
    if (line.startsWith("\\ ")) continue;
    if (oldLeft === 0 && newLeft === 0) {
      const counts = HUNK.exec(line);
      if (counts === null) return null;
      oldLeft = Number(counts[1] ?? 1);
      newLeft = Number(counts[2] ?? 1);
      continue;
    }
    if (!/^[ +-]/.test(line)) return null;
    if (line.startsWith("+")) counted.added++;
    if (line.startsWith("-")) counted.deleted++;
    // One line too many takes a count below zero, and it never comes back.
    if (!line.startsWith("+")) oldLeft--;
    if (!line.startsWith("-")) newLeft--;
  }
  return hunks.length > 0 && oldLeft === 0 && newLeft === 0 ? counted : null;
}

interface ShownFile extends LineCounts {
  // No section of it does anything but delete it. Git writes a type change as a deletion and then a
  // creation under the same name.
  onlyDeleted: boolean;
}

// Every file name the diff's headers show, the changed file itself or both names of a rename, with the
// lines counted over all its sections, less any that has a section cut short.
export function diffHeaderPaths(diff: string): Map<string, ShownFile> {
  const shown = new Map<string, ShownFile>();
  const cutShort = new Set<string>();
  // Git ends every line it writes, so a last line without its newline was cut.
  const ended = diff.endsWith("\n");
  // Every content line in a hunk starts with a space, "+", "-" or a backslash, and a binary patch line
  // holds no space, so only git's own lines can start with the texts matched here. Lines end at a
  // newline alone. A multiline regular expression would also start one after a carriage return inside
  // the content.
  const sections = `\n${ended ? diff.slice(0, -1) : diff}`.split(`\n${HEADER}`).slice(1);
  for (const [i, section] of sections.entries()) {
    const [header = "", ...lines] = section.split("\n");
    const last = i === sections.length - 1;
    const cut = last && (!ended || BEFORE_CONTENT.test(lines.at(-1) ?? ""));
    const counts = cut ? null : sectionCounts(lines);
    const deletes = lines[0]?.startsWith("deleted file mode ") === true;
    const cover = (name: string | null) => {
      if (name === null || name.includes(REPLACEMENT_CHARACTER)) return;
      if (counts === null) {
        cutShort.add(name);
        return;
      }
      const { added, deleted, onlyDeleted } = shown.get(name) ?? { added: 0, deleted: 0, onlyDeleted: true };
      shown.set(name, { added: added + counts.added, deleted: deleted + counts.deleted, onlyDeleted: onlyDeleted && deletes });
    };
    const moves = lines.flatMap((line) => {
      const move = /^(rename from|rename to|copy from|copy to) (.*)$/s.exec(line);
      return move === null ? [] : [{ kind: move[1]!, name: move[2]! }];
    });
    // Each of these lines names one side alone, so they win over the header, which can also read as a
    // change to some third file. A copy leaves its source in place, so its header says nothing about
    // a change to the source.
    for (const move of moves) {
      if (move.kind !== "copy from") cover(lineName(move.name));
    }
    if (moves.length === 0) cover(sameFileName(header, lines.some((line) => line.startsWith("index "))));
  }
  for (const name of cutShort) shown.delete(name);
  return shown;
}

// One entry of a changed-file listing.
export interface ListedFile {
  // The file's name, and after it the previous one when it was renamed.
  names: readonly string[];
  // As the listing gave them. One that is missing or malformed equals nothing this file counts, so it
  // leaves the file uncovered.
  added: unknown;
  deleted: unknown;
  // Whether the listing says the file is gone, which a type change is not.
  removed: boolean;
}

// The names of the listed files that the diff does not show whole.
export function uncoveredDiffPaths(diff: string | null, listing: readonly ListedFile[]): string[] {
  const shown = diffHeaderPaths(diff ?? "");
  return listing.flatMap(({ names, added, deleted, removed }) =>
    names.filter((name) => {
      const counts = shown.get(name);
      return counts === undefined || counts.added !== added || counts.deleted !== deleted || (counts.onlyDeleted && !removed);
    }),
  );
}
