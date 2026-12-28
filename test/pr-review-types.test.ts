// Tests for the four hoisted exports in tools/pr-review/types.ts that the plan otherwise defined
// twice, identically, across files this task does not own: RefusalError, the three severity/
// confidence Sets, SHA_RE, and parseRepo. Every later task imports these instead of redefining
// them, so a defect here would reach every file that trusts the shared copy.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  BELOW_FLOOR_SEVERITIES,
  CONFIDENCE_SET,
  CONFIDENCES,
  LOAD_BEARING_SET,
  LOAD_BEARING_SEVERITIES,
  PHASE_REFUSAL_CODES,
  RefusalError,
  SEVERITY_SET,
  SHA_RE,
  parseRepo,
} from "../tools/pr-review/types";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

describe("RefusalError", () => {
  test("is an Error, is instanceof RefusalError, and carries its name and message", () => {
    const err = new RefusalError("checkout has uncommitted changes");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RefusalError);
    expect(err.name).toBe("RefusalError");
    expect(err.message).toBe("checkout has uncommitted changes");
  });
});

// The arguments of the call whose opening parenthesis is just before `from`. Text in quotes is skipped, so
// a comma or a parenthesis in a message does not count.
function callArguments(source: string, from: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote = "";
  let start = from;
  for (let i = from; i < source.length; i++) {
    const char = source[i]!;
    if (quote !== "") {
      if (char === String.fromCharCode(92)) i++;
      else if (char === quote) quote = "";
    } else if (`"'\``.includes(char)) quote = char;
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char) && depth > 0) depth--;
    else if (depth === 0 && (char === "," || char === ")")) {
      args.push(source.slice(start, i).trim());
      start = i + 1;
      if (char === ")") return args.filter((arg) => arg !== "");
    }
  }
  throw new Error("a call never ends");
}

// The type of RefusalError's code says the same, but CI runs no type check.
describe("PHASE_REFUSAL_CODES", () => {
  const dir = join(import.meta.dir, "..", "tools", "pr-review");
  const sources = readdirSync(dir).filter((name) => name.endsWith(".ts") && name !== "types.ts").map((name) => [name, readFileSync(join(dir, name), "utf8")] as const);
  const thrown = sources.flatMap(([name, source]) => [...source.matchAll(/new RefusalError\(/g)].map((call) => ({ name, args: callArguments(source, call.index + call[0].length) })));

  test("holds the code of every refusal the reviewer throws, each written out where it is thrown", () => {
    const codes = thrown.filter(({ args }) => args.length !== 1).map(({ name, args }) => ({ name, code: args[1], known: PHASE_REFUSAL_CODES.some((code) => args[1] === JSON.stringify(code)) }));
    expect(codes.length).toBeGreaterThan(20);
    expect(codes.filter(({ known }) => !known)).toEqual([]);
  });

  test("holds no code that nothing uses", () => {
    // "refused" is the code of a refusal thrown without one.
    const unused = PHASE_REFUSAL_CODES.filter((code) => !sources.some(([, source]) => source.includes(JSON.stringify(code))) && code !== "refused");
    expect(unused).toEqual([]);
  });
});

describe("severity and confidence sets", () => {
  test("SEVERITY_SET holds exactly the union of both severity tuples", () => {
    const expected = [...LOAD_BEARING_SEVERITIES, ...BELOW_FLOOR_SEVERITIES].sort();
    expect([...SEVERITY_SET].sort()).toEqual(expected);
  });

  test("CONFIDENCE_SET holds exactly CONFIDENCES", () => {
    expect([...CONFIDENCE_SET].sort()).toEqual([...CONFIDENCES].sort());
  });

  test("LOAD_BEARING_SET holds exactly LOAD_BEARING_SEVERITIES", () => {
    expect([...LOAD_BEARING_SET].sort()).toEqual([...LOAD_BEARING_SEVERITIES].sort());
  });

  test("LOAD_BEARING_SET excludes every below-floor severity", () => {
    for (const severity of BELOW_FLOOR_SEVERITIES) {
      expect(LOAD_BEARING_SET.has(severity)).toBe(false);
    }
  });
});

describe("SHA_RE", () => {
  test("accepts a 40-character lowercase hex SHA", () => {
    expect(SHA_RE.test("a".repeat(40))).toBe(true);
    expect(SHA_RE.test("0123456789abcdef0123456789abcdef01234567")).toBe(true); // 40 hex chars, mixed digits and letters
  });

  test("rejects a SHA that is too short", () => {
    expect(SHA_RE.test("a".repeat(39))).toBe(false);
  });

  test("rejects a SHA that is too long", () => {
    expect(SHA_RE.test("a".repeat(41))).toBe(false);
  });

  test("rejects uppercase hex, since the plan's regex class is [0-9a-f] only", () => {
    expect(SHA_RE.test("A".repeat(40))).toBe(false);
    expect(SHA_RE.test("a".repeat(39) + "F")).toBe(false);
  });

  test("rejects non-hex characters", () => {
    expect(SHA_RE.test("g".repeat(40))).toBe(false);
    expect(SHA_RE.test("a".repeat(39) + "!")).toBe(false);
  });
});

describe("parseRepo", () => {
  test("accepts owner/name and splits it", () => {
    expect(parseRepo("Cringely/agent-harness-core")).toEqual({ owner: "Cringely", name: "agent-harness-core" });
  });

  test.each([
    ["no slash", "agent-harness-core"],
    ["more than one slash", "Cringely/agent-harness-core/extra"],
    ["empty string", ""],
    ["empty owner", "/agent-harness-core"],
    ["empty name", "Cringely/"],
    ["owner is a single dot", "./agent-harness-core"],
    ["owner is a double dot", "../agent-harness-core"],
    ["name is a single dot", "Cringely/."],
    ["name is a double dot", "Cringely/.."],
    ["a space in the name", "Cringely/agent harness core"],
    ["an at-sign in the owner", "@Cringely/agent-harness-core"],
    ["a slash-adjacent control character", "Cringely/agent-harness-core\n"],
  ])("rejects %s", (_label, repo) => {
    expect(parseRepo(repo)).toBeNull();
  });
});

// The reviewer reads these at the pull request's base commit. A project standards path that no longer
// exists in the tree refuses every review here, and a living document that does not is checked by no one.
describe("this repository's reviewer context paths, as the example hub config lists them", () => {
  const root = join(import.meta.dir, "..");
  test.each([...EXAMPLE_POLICY.projectStandards, ...EXAMPLE_POLICY.livingDocs])("%s exists in this repository", (path) => {
    expect(existsSync(join(root, path))).toBe(true);
  });
});
