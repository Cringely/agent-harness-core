// Tests for tools/pr-review/frames.ts (#146), the parser for every secret the hub reads on stdin. The
// input is written by the operator's own script around the 1Password CLI, so the clumsy forms matter as
// much as the hostile ones. No refusal may hold any part of what was sent.

import { describe, expect, test } from "bun:test";
import { MAX_FRAMES_BYTES, frameNames, frameRefs, parseSecretFrames, readSecretFrames } from "../tools/pr-review/frames";
import { parseHubConfig } from "../tools/pr-review/hub-config";
import { entry, configWith } from "./pr-review-policy-fixture";

const EXPECTED = ["app-id:reviewer", "app-key:reviewer", "identity", "public-scan"] as const;
// Synthetic. The words appear in no refusal text.
const CONTENT: Record<string, string> = {
  "app-id:reviewer": "1234567",
  "app-key:reviewer": "-----BEGIN zebra-----\nquartz+/=\n-----END zebra-----",
  identity: '{"names":["Fixture Person"],"emails":[]}',
  "public-scan": '{"terms":["walrus"],"staleIds":[]}',
};
const frame = (name: string, content = CONTENT[name]!, nl = "\n") => `HUB-FRAME ${name}${nl}${content}${nl}HUB-FRAME-END ${name}${nl}`;
const input = (names: readonly string[] = EXPECTED) => names.map((name) => frame(name)).join("");
const parse = (raw: string, expected: readonly string[] = EXPECTED) => parseSecretFrames(raw, expected);

function framesOf(raw: string, expected: readonly string[] = EXPECTED): Record<string, string> {
  const parsed = parse(raw, expected);
  if (!parsed.ok) throw new Error(parsed.reason);
  return Object.fromEntries(parsed.frames);
}

function refusal(raw: string, expected: readonly string[] = EXPECTED): string {
  const parsed = parse(raw, expected);
  if (parsed.ok) throw new Error("the input was accepted");
  return parsed.reason;
}

describe("what a frame holds", () => {
  test("frames parse in any order", () => {
    expect(framesOf(input())).toEqual(CONTENT);
    expect(framesOf(input([...EXPECTED].reverse()))).toEqual(CONTENT);
  });

  test("blank lines around frames, and no line break after the last one, are fine", () => {
    expect(framesOf(`\n \t\r\n${EXPECTED.map((name) => `${frame(name)}\r\n\n`).join("")}`.trimEnd())).toEqual(CONTENT);
  });

  // The runner writes the line break before the end line, or op read does. Only that one is dropped.
  test.each<[string, string, string]>([
    ["one line break before the end line", "abc", "abc"],
    ["a second line break, which the secret itself ended with", "abc\n", "abc\n"],
    ["spaces, tabs and blank lines", "\n  abc\t\n\n", "\n  abc\t\n\n"],
    ["CRLF inside", "abc\r\ndef", "abc\r\ndef"],
    ["text that is not ASCII", "Zoë 漢字", "Zoë 漢字"],
  ])("content keeps %s", (_name, written, held) => {
    expect(framesOf(frame("identity", written), ["identity"])).toEqual({ identity: held });
  });

  test("CRLF around a frame is not part of the content", () => {
    expect(framesOf(frame("identity", "abc", "\r\n"), ["identity"])).toEqual({ identity: "abc" });
    expect(framesOf(frame("identity", "abc\r\ndef\r\n", "\r\n"), ["identity"])).toEqual({ identity: "abc\r\ndef\r\n" });
  });
});

describe("what refuses", () => {
  const key = frame("app-key:reviewer");
  test.each<[string, string, string]>([
    ["a missing frame", input(EXPECTED.slice(1)), "app-id:reviewer"],
    ["no input", "", "app-id:reviewer"],
    ["a repeated frame", input() + frame("identity"), "identity"],
    ["a repeated frame with the same content, side by side", frame("identity") + input(), "identity"],
    ["an unknown name", input() + frame("walrus", "walrus"), "not expected"],
    ["a name repeated in another case", input() + frame("IDENTITY", "walrus"), "exact form"],
    ["a name with a space after it", input().replace("HUB-FRAME identity", "HUB-FRAME identity "), "exact form"],
    ["two spaces before a name", input().replace("HUB-FRAME identity", "HUB-FRAME  identity"), "exact form"],
    ["text after a name", input().replace("HUB-FRAME identity", "HUB-FRAME identity walrus"), "exact form"],
    ["no name", input() + "HUB-FRAME\n", "exact form"],
    ["a name of 65 characters", input() + frame("w".repeat(65), "walrus"), "exact form"],
    ["a marker in lowercase", input().replace("HUB-FRAME identity", "hub-frame identity"), "exact form"],
    ["an indented end line", input().replace("HUB-FRAME-END identity", " HUB-FRAME-END identity"), "exact form"],
    ["text before the first frame", `walrus\n${input()}`, "outside"],
    ["text after the last frame", `${input()}walrus`, "outside"],
    ["text between frames", key + "walrus\n" + input(["app-id:reviewer", "identity", "public-scan"]), "outside"],
    ["an end line naming another frame", input().replace("HUB-FRAME-END identity", "HUB-FRAME-END public-scan"), "identity"],
    ["an end line with no frame open", `HUB-FRAME-END identity\n${input()}`, "no frame open"],
    ["a frame that is never ended", input().replace("HUB-FRAME-END public-scan\n", ""), "never ends public-scan"],
    ["a frame opened inside another", input().replace("HUB-FRAME-END identity\n", ""), "inside identity"],
    ["a frame opened twice and ended once", input().replace("HUB-FRAME identity\n", "HUB-FRAME identity\nwalrus\nHUB-FRAME identity\n"), "inside identity"],
    ["an empty frame", input().replace(frame("identity"), "HUB-FRAME identity\nHUB-FRAME-END identity\n"), "identity"],
    ["a frame holding one empty line", input().replace(CONTENT.identity!, ""), "identity"],
    ["a frame holding blank lines only", input().replace(CONTENT.identity!, " \r\n\t"), "identity"],
    // op read --no-newline leaves the end line glued to the secret.
    ["an end line that does not start its line", input().replace("\nHUB-FRAME-END app-key:reviewer", "HUB-FRAME-END app-key:reviewer"), "exact form"],
    ["a byte order mark in front of a frame line", `\uFEFF${input()}`, "exact form"],
    ["an invisible character in front of an end line", input().replace("HUB-FRAME-END identity", "\u200BHUB-FRAME-END identity"), "exact form"],
    ["a carriage return in the middle of a line", input().replace("walrus", "wal\rrus"), "carriage return"],
    ["a doubled carriage return", input().replaceAll("\n", "\r\r\n"), "carriage return"],
    ["old Mac line endings", input().replaceAll("\n", "\r"), "carriage return"],
    ["bytes that were not UTF-8", input().replace("Fixture", "Fixt\uFFFDre"), "UTF-8"],
  ])("%s refuses", (_name, raw, says) => {
    const reason = refusal(raw);
    expect(reason).toContain(says);
    for (const secret of ["walrus", "zebra", "quartz", "Fixture", "1234567", "wwww"]) expect(reason).not.toContain(secret);
  });

  // Content that tries to close its own frame and write another one.
  test.each<[string, string]>([
    ["its own end line", "abc\nHUB-FRAME-END identity\nabc"],
    ["another frame's end line", "abc\nHUB-FRAME-END public-scan\nabc"],
    ["a whole other frame", `abc\n${frame("public-scan", "walrus")}abc`],
    ["its own end line and another frame's begin line", "abc\nHUB-FRAME-END identity\nHUB-FRAME public-scan\nwalrus"],
    ["its own end line and a whole other frame", `abc\nHUB-FRAME-END identity\n${frame("public-scan", "walrus")}HUB-FRAME identity\nabc`],
    ["its own end line twice, nothing after", "abc\nHUB-FRAME-END identity"],
  ])("content holding %s refuses", (_name, content) => {
    const reason = refusal(input().replace(CONTENT.identity!, content));
    expect(reason).not.toContain("abc");
    expect(reason).not.toContain("walrus");
  });

  test("an input over the size cap refuses, and one at the cap is read", () => {
    const sized = (bytes: number) => frame("identity", "é".padEnd(bytes - Buffer.byteLength(frame("identity", "é"), "utf8") + 1, "x"));
    expect(Buffer.byteLength(sized(MAX_FRAMES_BYTES), "utf8")).toBe(MAX_FRAMES_BYTES);
    expect(parse(sized(MAX_FRAMES_BYTES), ["identity"]).ok).toBe(true);
    expect(refusal(sized(MAX_FRAMES_BYTES + 1), ["identity"])).toContain("larger than");
  });

  test.each([
    ["short lines", "x\n"],
    ["carriage returns", "\r\n"],
    ["half markers", "hub-fram\n"],
    ["one long line", "h"],
  ])("a full-size input of %s takes time in proportion to its size", (_name, unit) => {
    const raw = `HUB-FRAME identity\n${unit.repeat(Math.floor((MAX_FRAMES_BYTES - 100) / unit.length))}`;
    const started = performance.now();
    expect(parse(raw, ["identity"]).ok).toBe(false);
    // Some tens of milliseconds here. Work that grows with the square of the size takes minutes, so the limit
    // leaves a busy machine plenty of room.
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 120_000);
});

describe("readSecretFrames()", () => {
  test("reads piped frames", async () => {
    const read = await readSecretFrames({ isTTY: false, read: async () => input() }, EXPECTED);
    expect(read.ok && Object.fromEntries(read.frames)).toEqual(CONTENT);
  });

  test("a console stdin refuses without being read", async () => {
    let reads = 0;
    const read = await readSecretFrames({ isTTY: true, read: async () => (reads++, input()) }, EXPECTED);
    expect([read.ok, reads]).toEqual([false, 0]);
  });

  test("a stdin that never ends refuses", async () => {
    const read = await readSecretFrames({ isTTY: false, read: () => new Promise(() => {}) }, EXPECTED, { timeoutMs: 20 });
    expect(read.ok).toBe(false);
  });

  test("a stdin that cannot be read refuses, and the error is not repeated", async () => {
    const read = await readSecretFrames({ isTTY: false, read: () => Promise.reject(new Error("walrus")) }, EXPECTED);
    expect(read.ok).toBe(false);
    expect(JSON.stringify(read)).not.toContain("walrus");
  });
});

describe("the frames a config asks for", () => {
  const app = (n: number) => ({ appIdRef: `op://vault/item-${n}/id`, keyRef: `op://vault/item-${n}/key`, botUserId: 1000 + n });
  const parsed = parseHubConfig(
    configWith([entry()], { apps: { reviewer: app(1), second: app(2) }, identityRef: "op://vault/identity/field", publicScanRef: "op://vault/scan/field" }),
  );
  if (!parsed.ok) throw new Error(parsed.reason);

  // Every App, one no entry uses included: the hub mints for any of them.
  test("two for each App, then the identity and the public scan, each with its own reference", () => {
    expect(frameRefs(parsed.config)).toEqual([
      { name: "app-id:reviewer", ref: "op://vault/item-1/id" },
      { name: "app-key:reviewer", ref: "op://vault/item-1/key" },
      { name: "app-id:second", ref: "op://vault/item-2/id" },
      { name: "app-key:second", ref: "op://vault/item-2/key" },
      { name: "identity", ref: "op://vault/identity/field" },
      { name: "public-scan", ref: "op://vault/scan/field" },
    ]);
    expect(frameNames(parsed.config)).toEqual(frameRefs(parsed.config).map(({ name }) => name));
  });

  test("the longest App name the config takes still makes a name a frame may have", () => {
    const longest = parseHubConfig(configWith([entry({ app: "a".repeat(40) })], { apps: { ["a".repeat(40)]: app(1) } }));
    if (!longest.ok) throw new Error(longest.reason);
    const names = frameNames(longest.config);
    expect(parse(names.map((name) => frame(name, "abc")).join(""), names).ok).toBe(true);
  });
});
