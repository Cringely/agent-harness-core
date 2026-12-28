// Which changed files the diff under review never showed. Capture C5 (acceptance/live-captures.md) read
// a complete compare diff at 305 files and did not look for the size at which it stops being
// complete, so it is checked against the changed-file listing. This finds a file with no header. It does not notice a file whose header is there and
// whose content was cut short.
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

// Every file name the diff's headers show: the changed file itself, or both names of a rename.
export function diffHeaderPaths(diff: string): Set<string> {
  const paths = new Set<string>();
  const cover = (name: string | null) => {
    if (name !== null && !name.includes(REPLACEMENT_CHARACTER)) paths.add(name);
  };
  // Every content line in a hunk starts with a space, "+", "-" or a backslash, and a binary patch line
  // holds no space, so only git's own lines can start with the texts matched here. Lines end at a
  // newline alone. A multiline regular expression would also start one after a carriage return inside
  // the content.
  for (const section of `\n${diff}`.split(`\n${HEADER}`).slice(1)) {
    const [header = "", ...lines] = section.split("\n");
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
  return paths;
}

// The changed files, and the previous names of renamed ones, that have no header in the diff.
export function uncoveredDiffPaths(diff: string | null, changedFiles: readonly string[]): string[] {
  if (diff === null) return [...changedFiles];
  const covered = diffHeaderPaths(diff);
  return changedFiles.filter((path) => !covered.has(path));
}
