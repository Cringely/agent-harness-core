// Tests for tools/pr-review/child-input.ts (#146), what a phase of a review reads on stdin.

import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { MAX_CHILD_INPUT_BYTES, StaticTokenMinter, readChildInput } from "../tools/pr-review/child-input";
import { entry } from "./pr-review-policy-fixture";

// Synthetic. No reason may hold any part of it.
const TOKEN = "fixtureTOKEN_0123456789abcdefghij";
const IDENTITY = { names: ["Fixture Person"], emails: ["fixture@example.test"] };

const input = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  token: TOKEN,
  identity: IDENTITY,
  entry: entry(),
  botUserId: 1001,
  publicScan: null,
  ...overrides,
});
const without = (key: string) => Object.fromEntries(Object.entries(input()).filter(([name]) => name !== key));
const piped = (text: string) => ({ isTTY: false, read: async () => text });
const read = (raw: unknown) => readChildInput(piped(typeof raw === "string" ? raw : JSON.stringify(raw)));

async function refusal(raw: unknown): Promise<string> {
  const loaded = await read(raw);
  if (loaded.ok) throw new Error("the input was accepted");
  return loaded.reason;
}

describe("readChildInput()", () => {
  test("hands back every field of a valid input", async () => {
    const loaded = await read(input());
    expect(loaded).toEqual({ ok: true, value: input() as any });
  });

  test("a public scan is handed back too", async () => {
    const publicScan = { terms: ["Fixture"], staleIds: ["abcdef1"] };
    const loaded = await read(input({ publicScan }));
    expect(loaded.ok && loaded.value.publicScan).toEqual(publicScan);
  });

  test.each([
    ["of 20 characters", "x".repeat(20)],
    ["of 4096 characters", "x".repeat(4096)],
    ["in GitHub's older form", "ghs_fixture_fixture_x"],
    // The prefix, an app id and a JWT: two dots, and a hyphen, which base64url can hold.
    ["in GitHub's current form", `ghs_1001_${"h".repeat(36)}.${"p".repeat(100)}.${"s".repeat(120)}-${"s".repeat(121)}`],
  ])("accepts a token %s", async (_name, token) => {
    const loaded = await read(input({ token }));
    expect(loaded.ok && loaded.value.token).toBe(token);
  });

  test.each<[string, unknown]>([
    ["an extra key", input({ extra: 1 })],
    ["an extra identity key", input({ identity: { ...IDENTITY, extra: 1 } })],
    ["an extra entry key", input({ entry: entry({ extra: 1 }) })],
    ["an extra key in a required check", input({ entry: entry({ requiredChecks: [{ name: "build", appSlug: "github-actions", extra: 1 }] }) })],
    ["an extra public scan key", input({ publicScan: { terms: ["a"], staleIds: [], extra: 1 } })],
    ["a token with a space", input({ token: `${TOKEN} x` })],
    ["a token with a line break at its end", input({ token: `${TOKEN}\n` })],
    ["a token of 19 characters", input({ token: "x".repeat(19) })],
    ["a token of 4097 characters", input({ token: "x".repeat(4097) })],
    ["a token in a list", input({ token: [TOKEN] })],
    ["an invalid entry", input({ entry: entry({ mode: "approve" }) })],
    ["a null entry", input({ entry: null })],
    ["a null identity", input({ identity: null })],
    ["an identity with no names key", input({ identity: { emails: ["fixture@example.test"] } })],
    ["an identity with no emails key", input({ identity: { names: ["Fixture Person"] } })],
    ["an identity declaring nothing", input({ identity: { names: [], emails: [] } })],
    ["a blank name", input({ identity: { names: [" "], emails: [] } })],
    ["bot user id 0", input({ botUserId: 0 })],
    ["a fractional bot user id", input({ botUserId: 1.5 })],
    ["a bot user id as text", input({ botUserId: "1001" })],
    ["a public scan with no terms", input({ publicScan: { terms: [], staleIds: [] } })],
    ["a public scan that is false", input({ publicScan: false })],
    ["a list", [input()]],
    ["null", null],
    ["empty text", ""],
    ["text that is not JSON", `${TOKEN} is not JSON`],
    ["nesting too deep to check", `${"[".repeat(200_000)}${"]".repeat(200_000)}`],
  ])("refuses %s, and the reason holds no part of the token", async (_name, raw) => {
    const reason = await refusal(raw);
    for (let i = 0; i + 8 <= TOKEN.length; i++) expect(reason).not.toContain(TOKEN.slice(i, i + 8));
    for (const value of ["Fixture Person", "fixture@example.test", "owner/example"]) expect(reason).not.toContain(value);
  });

  test.each(Object.keys(input()))("refuses an input with no %s", async (key) => {
    expect((await read(without(key))).ok).toBe(false);
  });

  // JSON.parse keeps the last of two without a word, so the other value would go unseen.
  test.each([
    ["token", `{"token":"${"x".repeat(20)}",`, "{"],
    ["mode", '"mode":"comment-only","mode"', '"mode"'],
    ["names", '"names":[],"names"', '"names"'],
  ])("refuses a repeated %s", async (_name, replacement, original) => {
    const raw = JSON.stringify(input()).replace(original, replacement);
    expect(JSON.parse(raw)).toEqual(input());
    expect(await refusal(raw)).toContain("repeats a key");
  });

  test("refuses an input over the size cap, and reads one at the cap", async () => {
    const raw = JSON.stringify(input());
    expect((await read(raw.padEnd(MAX_CHILD_INPUT_BYTES))).ok).toBe(true);
    expect(await refusal(raw.padEnd(MAX_CHILD_INPUT_BYTES + 1))).toContain("larger than");
  });

  test("refuses a console stdin without reading it", async () => {
    let reads = 0;
    const loaded = await readChildInput({ isTTY: true, read: async () => (reads++, JSON.stringify(input())) });
    expect([loaded.ok, reads]).toEqual([false, 0]);
  });

  test("refuses when nothing arrives in time", async () => {
    const loaded = await readChildInput({ isTTY: false, read: () => new Promise(() => {}) }, { timeoutMs: 20 });
    expect(loaded.ok).toBe(false);
  });

  test("refuses when stdin cannot be read, and does not repeat the error", async () => {
    const loaded = await readChildInput({ isTTY: false, read: () => Promise.reject(new Error(TOKEN)) });
    expect(loaded.ok).toBe(false);
    expect(JSON.stringify(loaded)).not.toContain(TOKEN);
  });
});

describe("StaticTokenMinter", () => {
  test("mints the token it was given, every time", async () => {
    const minter = new StaticTokenMinter(TOKEN);
    expect([(await minter.mint()).token, (await minter.mint()).token]).toEqual([TOKEN, TOKEN]);
  });

  test("printing it shows no token", () => {
    const minter = new StaticTokenMinter(TOKEN);
    for (const text of [inspect(minter, { depth: 5, showHidden: true }), Bun.inspect(minter), JSON.stringify(minter), String(minter)]) {
      expect(text).not.toContain(TOKEN);
    }
  });
});
