// Tests for tools/pr-review/public-scan.ts, the scan a public repository's review passes before it is
// posted (#146). Every term here is synthetic. A character that does not show, or that a typed escape
// could turn into something else, is built from its code point.

import { describe, expect, test } from "bun:test";
import { findPublicScanHits, parsePublicScan, type PublicScan } from "../tools/pr-review/public-scan";
import { fenced } from "../tools/pr-review/render";
import { RefusalError } from "../tools/pr-review/types";

const cp = (...points: number[]) => String.fromCodePoint(...points);
const scan = (terms: string[], staleIds: string[] = []): PublicScan => ({ terms, staleIds });
const HIT = ["personal term #1"];

describe("parsePublicScan()", () => {
  test("keeps both lists", () => {
    const value = { terms: ["Fixture", "Example Project"], staleIds: ["abcdef1", "0".repeat(40)] };
    expect(parsePublicScan(JSON.stringify(value))).toEqual({ ok: true, value });
    expect(parsePublicScan('{"terms":["Fixture"],"staleIds":[]}').ok).toBe(true);
  });

  test.each([
    ["no terms", '{"terms":[],"staleIds":[]}'],
    ["no terms and no staleIds key", '{"terms":[]}'],
    ["no staleIds key", '{"terms":["a"]}'],
    ["no terms key", '{"staleIds":["abcdef1"]}'],
    ["terms as a string", '{"terms":"a","staleIds":[]}'],
    ["a term that is not a string", '{"terms":[7],"staleIds":[]}'],
    ["a blank term", '{"terms":[" "],"staleIds":[]}'],
    ["a blank term behind a good one", '{"terms":["a",""],"staleIds":[]}'],
    ["a stale id that is not hex", '{"terms":["a"],"staleIds":["XYZ"]}'],
    ["a stale id of 6 characters", '{"terms":["a"],"staleIds":["abcdef"]}'],
    ["a stale id of 41 characters", JSON.stringify({ terms: ["a"], staleIds: ["a".repeat(41)] })],
    ["an uppercase stale id", '{"terms":["a"],"staleIds":["ABCDEF1"]}'],
    ["a stale id with a line break after it", '{"terms":["a"],"staleIds":["abcdef1\\n"]}'],
    ["a stale id that is a number", '{"terms":["a"],"staleIds":[1234567]}'],
    ["another key", '{"terms":["a"],"staleIds":[],"x":1}'],
    ["the terms key twice, of which JSON.parse would keep one", '{"terms":["a"],"terms":["b"],"staleIds":[]}'],
    ["an array", "[]"],
    ["null", "null"],
    ["text that is not JSON", "{terms:"],
    ["nothing", ""],
    ["a value nested too deeply to walk", `{"terms":["a"],"staleIds":${"[".repeat(100_000)}${"]".repeat(100_000)}}`],
  ])("refuses %s", (_label, raw) => {
    expect(parsePublicScan(raw).ok).toBe(false);
  });

  // Matching drops these characters, so such a term would be looked for as nothing at all.
  test.each([
    ["a zero-width space", [0x200b]],
    ["a soft hyphen", [0xad]],
    ["a byte-order mark and spaces", [0x20, 0xfeff, 0x3000]],
    ["a tag character", [0xe0020]],
    ["a control character", [0x07]],
  ])("refuses a term that is only %s", (_label, points) => {
    expect(parsePublicScan(JSON.stringify({ terms: ["Fixture", cp(...points)], staleIds: [] })).ok).toBe(false);
  });

  test("a reason never quotes the input", () => {
    for (const raw of ['{"terms":["Fixture"],"staleIds":["Fixture"]}', '{"terms":["Fixture"],"staleIds":[],"Fixture":1}', "Fixture", '{"terms":["Fixture",""],"staleIds":[]}']) {
      const result = parsePublicScan(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).not.toContain("Fixture");
    }
  });
});

describe("findPublicScanHits()", () => {
  test("a clean text: no hits", () => {
    expect(findPublicScanHits("No findings at or above the floor.", scan(["Fixture"], ["abcdef1"]))).toEqual([]);
  });

  test("each hit is a class and a number, in the order of the lists", () => {
    const hits = findPublicScanHits("beta, then alpha, then 1234567", scan(["alpha", "gamma", "beta"], ["abcdef1", "1234567"]));
    expect(hits).toEqual(["personal term #1", "personal term #3", "stale commit id #2"]);
  });

  test("a term inside a longer word hits", () => {
    expect(findPublicScanHits("prefixtures", scan(["Fixture"]))).toEqual(HIT);
  });

  test("a stale id prefix hits case-insensitively", () => {
    expect(findPublicScanHits("see ABCDEF1", scan([], ["abcdef1"]))).toEqual(["stale commit id #1"]);
    expect(findPublicScanHits(`see abcdef1${"0".repeat(33)}`, scan([], ["abcdef1"]))).toEqual(["stale commit id #1"]);
  });

  // GitHub and people write a commit id short, so a listed full id must be found in that form too.
  test.each([7, 10, 12, 39, 40])("a listed full id is found when the text writes its first %p characters", (length) => {
    const full = "abcdef1234567890abcdef1234567890abcdef12";
    const lists = scan(["Fixture"], ["fedcba9", full]);
    expect(findPublicScanHits(`see https://github.com/owner/example/commit/${full.slice(0, length)}.`, lists)).toEqual(["stale commit id #2"]);
    expect(findPublicScanHits("see abcdef2", lists)).toEqual([]);
  });

  test.each([
    ["a zero-width space (U+200B)", `Fix${cp(0x200b)}ture`],
    ["a zero-width joiner (U+200D)", `Fix${cp(0x200d)}ture`],
    ["a soft hyphen", `Fix${cp(0xad)}ture`],
    ["a tag character", `Fix${cp(0xe0020)}ture`],
    ["a bidirectional override", `Fix${cp(0x202e)}ture`],
    ["a control character", `Fix${cp(0x07)}ture`],
  ])("a term split by %s still hits", (_label, text) => {
    expect(findPublicScanHits(text, scan(["Fixture"]))).toEqual(HIT);
  });

  test.each([
    ["another case", "fIXTURE pERSON"],
    ["fullwidth letters", `${cp(0xff26)}ixture Person`],
    ["a line break between its words", "Fixture\nPerson"],
    ["a Windows line break and an indent", "Fixture\r\n    Person"],
    ["a no-break space", `Fixture${cp(0xa0)}Person`],
    ["several spaces", "Fixture   Person"],
  ])("a two-word term with %s hits", (_label, text) => {
    expect(findPublicScanHits(fenced(text), scan(["Fixture Person"]))).toEqual(HIT);
  });

  // One letter case can have two spellings: a sharp s (U+00DF) is SS in capitals, and a Greek sigma has
  // its own form (U+03C2) at the end of a word.
  test.each([
    ["a sharp s written as SS", `Strau${cp(0xdf)}e`, "STRAUSSE"],
    ["SS written as a sharp s", "Strausse", `Strau${cp(0xdf)}e`],
    ["a capital sharp s", `Strau${cp(0xdf)}e`, `STRAU${cp(0x1e9e)}E`],
    ["a final sigma inside a longer word", cp(0x3bf, 0x3b4, 0x3bf, 0x3c2), cp(0x39f, 0x394, 0x39f, 0x3a3, 0x391)],
  ])("a term is found in another letter case: %s", (_label, term, text) => {
    expect(findPublicScanHits(text, scan([term]))).toEqual(HIT);
  });

  test("a term with spaces or an invisible character around it is looked for without them", () => {
    for (const term of [" Fixture ", `${cp(0x200b)} Fixture`]) expect(findPublicScanHits("(Fixture)", scan([term]))).toEqual(HIT);
  });

  test("an accented term hits however the accent is written, a hidden character between letter and accent included", () => {
    const composed = `Zo${cp(0xeb)}`;
    const split = `Zoe${cp(0x308)}`;
    expect(findPublicScanHits(split, scan([composed]))).toEqual(HIT);
    expect(findPublicScanHits(composed, scan([split]))).toEqual(HIT);
    expect(findPublicScanHits(`Zoe${cp(0x200b, 0x308)}`, scan([composed]))).toEqual(HIT);
  });

  // The documented misses (README, "Limits"). The body shows model text in fences, so a reader sees
  // these marks as typed.
  test.each([
    ["a line break inside a word", "Fix\nture"],
    ["markdown emphasis inside a word", "Fix**ture**"],
    ["an HTML entity for one letter", "Fi&#120;ture"],
    ["a combining mark after a letter", `Fix${cp(0x301)}ture`],
    ["a Turkish dotted capital I", `F${cp(0x130)}XTURE`],
  ])("a term broken by %s is not caught", (_label, text) => {
    expect(findPublicScanHits(text, scan(["Fixture"]))).toEqual([]);
  });

  // parsePublicScan refuses these. A scan built by hand must not report "clean" on them either.
  test.each([
    ["a blank term", scan(["Fixture", " "])],
    ["a term that is only a zero-width space", scan([cp(0x200b)])],
    ["a blank stale id", scan(["Fixture"], [""])],
    ["nothing at all", scan([])],
  ])("a scan holding %s throws, naming no term", (_label, value) => {
    const attempt = () => findPublicScanHits("some text", value);
    expect(attempt).toThrow(RefusalError);
    expect(attempt).not.toThrow("Fixture");
  });
});
