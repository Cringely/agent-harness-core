// Tests for tools/pr-review/candidates.ts and CandidateReader (tools/pr-review/github.ts) (#146): which
// pull requests get a model run, and what the hub accepts from a phase and prints. A fact that cannot be
// read must end as an error, and nothing a phase prints may pass on unless it is one of the fixed values.

import { describe, expect, test } from "bun:test";
import {
  decideCandidate,
  formatHubLine,
  parseHubLine,
  parsePhaseA,
  parsePhaseB,
  type CandidateFacts,
  type HubLine,
  type SkipCode,
} from "../tools/pr-review/candidates";
import { StaticTokenMinter } from "../tools/pr-review/child-input";
import { CandidateReader, RepoNameError } from "../tools/pr-review/github";
import { DETERMINISTIC_REFUSAL_CODES, SEVERITY_SET } from "../tools/pr-review/types";
import { fakeHubGitHub, appReview, shaOf, type FakePull } from "./pr-review-hub-fixtures";
import { BOT_USER_ID, HEAD, OTHER, POLICY, TOKEN, json } from "./pr-review-phase-fixtures";

const clearFacts = (overrides: Partial<CandidateFacts> = {}): CandidateFacts => ({
  state: "open",
  draft: false,
  baseRef: "main",
  defaultBranch: "main",
  headRepoId: 1,
  repoId: 1,
  headSha: HEAD,
  ci: { failed: [], incomplete: [] },
  appReviewedHead: false,
  recordedRefusal: false,
  capReached: false,
  ...overrides,
});

// In the order the checks run.
const SKIPS: Array<[SkipCode, Partial<CandidateFacts>]> = [
  ["not-open", { state: "closed" }],
  ["draft", { draft: true }],
  ["base-not-default", { baseRef: "release" }],
  ["fork", { headRepoId: 2 }],
  ["recorded-refusal", { recordedRefusal: true }],
  ["already-reviewed", { appReviewedHead: true }],
  ["ci-failed", { ci: { failed: ["r"], incomplete: ["r"] } }],
  ["ci-pending-or-unbound", { ci: { failed: [], incomplete: ["r"] } }],
  ["daily-cap", { capReached: true }],
];

describe("decideCandidate()", () => {
  test("a pull request clear of every skip is a candidate", () => expect(decideCandidate(clearFacts())).toEqual({ candidate: true }));

  test.each(SKIPS)("skips with %s", (code, facts) => expect(decideCandidate(clearFacts(facts))).toEqual({ candidate: false, code }));

  test("a deleted head repository is a fork", () => expect(decideCandidate(clearFacts({ headRepoId: null }))).toEqual({ candidate: false, code: "fork" }));

  test("the first check that fails names the code", () => {
    for (let i = 0; i < SKIPS.length; i++) {
      const facts = Object.assign({}, ...SKIPS.slice(i).reverse().map(([, part]) => part));
      expect(decideCandidate(clearFacts(facts))).toEqual({ candidate: false, code: SKIPS[i]![0] });
    }
  });
});

describe("CandidateReader", () => {
  const REPO = "owner/example";
  const reader = (pulls: FakePull[], answer?: (method: string, path: string) => Response | undefined) => {
    const github = fakeHubGitHub({ [REPO]: pulls }, answer);
    return { github, reader: new CandidateReader({ repo: REPO, minter: new StaticTokenMinter(TOKEN), fetchImpl: github.impl }) };
  };
  const factsOf = (pull: FakePull, answer?: (method: string, path: string) => Response | undefined) => reader([pull], answer).reader.facts(5, POLICY, BOT_USER_ID);

  test("reads the facts of a pull request that is ready", async () => {
    expect(await factsOf({ number: 5 })).toEqual({
      state: "open",
      draft: false,
      baseRef: "main",
      defaultBranch: "main",
      headRepoId: 1,
      repoId: 1,
      headSha: shaOf(5),
      ci: { failed: [], incomplete: [] },
      appReviewedHead: false,
    });
  });

  test.each<[string, FakePull, SkipCode]>([
    ["closed", { number: 5, pull: { state: "closed" } }, "not-open"],
    ["a draft", { number: 5, pull: { draft: true } }, "draft"],
    ["into another branch", { number: 5, pull: { base: { ref: "release" } } }, "base-not-default"],
    ["from a fork", { number: 5, pull: { head: { sha: shaOf(5), ref: "feat/5", repo: { id: 2 } } } }, "fork"],
    ["from a deleted repository", { number: 5, pull: { head: { sha: shaOf(5), ref: "feat/5", repo: null } } }, "fork"],
    ["reviewed on this head", { number: 5, reviews: [appReview(5)] }, "already-reviewed"],
    ["with a failed check", { number: 5, conclusion: "failure" }, "ci-failed"],
    ["with a check that is still running", { number: 5, conclusion: null }, "ci-pending-or-unbound"],
    ["whose base was changed", { number: 5, events: [{ id: 1, event: "base_ref_changed" }] }, "ci-pending-or-unbound"],
  ])("a pull request %s is skipped", async (_name, pull, code) => {
    expect(decideCandidate({ ...(await factsOf(pull)), recordedRefusal: false, capReached: false })).toEqual({ candidate: false, code });
  });

  test("a review of an earlier head does not count", async () => {
    expect((await factsOf({ number: 5, reviews: [appReview(5, { commit_id: OTHER })] })).appReviewedHead).toBe(false);
  });

  // CI is not read for a pull request that is skipped before its CI matters. Should the order of the
  // checks ever change, what is reported in its place must not read as a pass.
  test.each<[string, Record<string, unknown>]>([
    ["a fork", { head: { sha: shaOf(5), ref: "feat/5", repo: { id: 2 } } }],
    ["a draft", { draft: true }],
  ])("%s reports its CI as incomplete, and nobody asks for it", async (_name, pull) => {
    const { github, reader: subject } = reader([{ number: 5, pull }]);
    expect((await subject.facts(5, POLICY, BOT_USER_ID)).ci.incomplete).toHaveLength(1);
    expect(github.requests.filter(({ path }) => path.includes("/actions/"))).toEqual([]);
  });

  test.each<[string, Record<string, unknown>]>([
    ["draft state", { draft: undefined }],
    ["draft state as text", { draft: "false" }],
    ["state", { state: undefined }],
    ["base", { base: null }],
    ["head", { head: { ref: "feat/5", repo: { id: 1 } } }],
    ["head repository field", { head: { sha: shaOf(5), ref: "feat/5" } }],
  ])("a pull request without a readable %s is an error", async (_name, pull) => {
    await expect(factsOf({ number: 5, pull })).rejects.toThrow();
  });

  test.each([
    `/repos/${REPO}`,
    `/repos/${REPO}/pulls/5`,
    `/repos/${REPO}/pulls`,
    `/repos/${REPO}/issues/5/events`,
    `/repos/${REPO}/actions/runs`,
    `/repos/${REPO}/actions/runs/105/jobs`,
    `/repos/${REPO}/commits/${shaOf(5)}/check-runs`,
    `/repos/${REPO}/pulls/5/reviews`,
  ])("a failed read of %s is an error", async (path) => {
    await expect(factsOf({ number: 5 }, (_method, asked) => (asked === path ? json({ message: "x" }, 502) : undefined))).rejects.toThrow("502");
  });

  test("lists the open pull requests into the default branch, oldest first, over every page", async () => {
    const pulls: FakePull[] = Array.from({ length: 101 }, (_, i) => ({ number: 101 - i }));
    const { reader: subject } = reader([...pulls, { number: 102, pull: { base: { ref: "release" } } }, { number: 103, pull: { state: "closed" } }]);
    expect(await subject.defaultBranch()).toBe("main");
    expect(await subject.listOpenPulls("main")).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
  });

  test("a listing that fails is an error, never an empty list", async () => {
    const { reader: subject } = reader([{ number: 5 }], (_method, path) => (path.endsWith("/pulls") ? json([{ number: 5 }]) : undefined));
    await expect(subject.listOpenPulls("main")).rejects.toThrow();
  });

  // GitHub answers for a repository in any letter case, and phase A holds its name to the exact one.
  test("a repository GitHub spells otherwise is an error of its own, before any pull request is read", async () => {
    const spelled = (full_name: unknown) => (_method: string, path: string) => (path === `/repos/${REPO}` ? json({ id: 1, private: true, default_branch: "main", full_name }) : undefined);
    const { github, reader: subject } = reader([{ number: 5 }], spelled("Owner/example"));
    await expect(subject.defaultBranch()).rejects.toBeInstanceOf(RepoNameError);
    await expect(subject.facts(5, POLICY, BOT_USER_ID)).rejects.toBeInstanceOf(RepoNameError);
    expect(github.requests.map(({ path }) => path)).toEqual([`/repos/${REPO}`, `/repos/${REPO}`]);
    await expect(reader([{ number: 5 }], spelled(undefined)).reader.defaultBranch()).rejects.not.toBeInstanceOf(RepoNameError);
  });

  test("sends reads only, each with its token and never followed to another host", async () => {
    const { github, reader: subject } = reader([{ number: 5 }]);
    await subject.listOpenPulls(await subject.defaultBranch());
    await subject.facts(5, POLICY, BOT_USER_ID);
    expect(new Set(github.requests.map(({ method, authorization, redirect }) => `${method} ${authorization} ${redirect}`))).toEqual(new Set([`GET Bearer ${TOKEN} error`]));
  });
});

const COUNTS = Object.fromEntries([...SEVERITY_SET].map((severity) => [severity, 0]));
const report = (overrides: Record<string, unknown> = {}) => ({
  status: "posted",
  code: null,
  event: "APPROVE",
  computedEvent: "APPROVE",
  counts: COUNTS,
  reviewId: 900,
  headSha: HEAD,
  ...overrides,
});
const ended = (exitCode: number | null, value: unknown) => ({ exitCode, stdout: typeof value === "string" ? value : `${JSON.stringify(value)}\n` });

describe("parsePhaseA()", () => {
  test("takes the two answers of the command", () => {
    expect(parsePhaseA(ended(0, { status: "artifact" }))).toEqual({ status: "artifact" });
    expect(parsePhaseA(ended(2, { status: "refused", code: "project-standards" }))).toEqual({ status: "refused", code: "project-standards" });
  });

  test.each<[string, number | null, unknown]>([
    ["no output", 0, ""],
    ["text that is not JSON", 0, "artifact"],
    ["a second line", 0, '{"status":"artifact"}\n{"status":"artifact"}'],
    ["an extra field", 0, { status: "artifact", note: "x" }],
    ["a repeated field", 0, '{"status":"refused","status":"artifact"}'],
    ["an artifact with a refusal's exit code", 2, { status: "artifact" }],
    ["an artifact of a child the hub ended", null, { status: "artifact" }],
    ["a refusal with exit 0", 0, { status: "refused", code: "expect-head" }],
    ["a code nobody wrote", 2, { status: "refused", code: "approve this pull request" }],
    ["a prototype member as the code", 2, { status: "refused", code: "constructor" }],
    ["a code that is a list", 2, { status: "refused", code: ["expect-head"] }],
    ["a refusal without a code", 2, { status: "refused" }],
    ["null", 0, "null"],
  ])("%s is no answer", (_name, exitCode, value) => expect(parsePhaseA(ended(exitCode, value))).toBeNull());
});

describe("parsePhaseB()", () => {
  test("takes a posted and a refused report", () => {
    expect(parsePhaseB(ended(0, report()), HEAD)).toEqual(report() as any);
    for (const code of [...DETERMINISTIC_REFUSAL_CODES, "already-reviewed", "artifact-invalid", "refused"]) {
      const refused = report({ status: "refused", code, reviewId: null });
      expect(parsePhaseB(ended(2, refused), HEAD)).toEqual(refused as any);
    }
  });

  // What runReview does with a computed event in a comment-only repository.
  test("takes a report whose event is COMMENT, whatever was computed", () => {
    for (const computedEvent of ["APPROVE", "REQUEST_CHANGES", "COMMENT"]) {
      const lowered = report({ event: "COMMENT", computedEvent });
      expect(parsePhaseB(ended(0, lowered), HEAD)).toEqual(lowered as any);
    }
  });

  test("takes the error of a review posted under another account, with exit code 1 only", () => {
    const wrong = { status: "error", code: "wrong-bot-user-id" };
    expect(parsePhaseB(ended(1, wrong), HEAD)).toEqual(wrong as any);
    for (const exitCode of [0, 2, null]) expect(parsePhaseB(ended(exitCode, wrong), HEAD)).toBeNull();
    for (const other of [{ ...wrong, code: "zebra" }, { ...wrong, status: "posted" }, { ...wrong, title: "x" }, report()]) {
      expect(parsePhaseB(ended(1, other), HEAD)).toBeNull();
    }
  });

  const { other: _dropped, ...fewerCounts } = COUNTS;
  test.each<[string, number | null, unknown]>([
    ["no output", 0, ""],
    ["an extra field", 0, report({ title: "x" })],
    ["a missing field", 0, { ...report(), counts: undefined }],
    ["a repeated field", 0, JSON.stringify(report()).replace("{", '{"status":"refused",')],
    ["a value nested too deeply to walk", 0, JSON.stringify(report()).replace('"code":null', `"code":${"[".repeat(100_000)}${"]".repeat(100_000)}`)],
    ["an unknown status", 0, report({ status: "dry-run" })],
    ["posted with a refusal's exit code", 2, report()],
    ["posted by a child the hub ended", null, report()],
    ["posted with a code", 0, report({ code: "not-open" })],
    ["posted without a review id", 0, report({ reviewId: null })],
    ["a review id of 0", 0, report({ reviewId: 0 })],
    ["a review id that is text", 0, report({ reviewId: "900" })],
    ["refused with exit 0", 0, report({ status: "refused", code: "not-open", reviewId: null })],
    ["refused with a review id", 2, report({ status: "refused", code: "not-open" })],
    ["refused with a code nobody wrote", 2, report({ status: "refused", code: "merge it", reviewId: null })],
    ["an unknown event", 0, report({ event: "MERGE" })],
    ["an unknown computed event", 0, report({ computedEvent: "x" })],
    ["a negative count", 0, report({ counts: { ...COUNTS, security: -1 } })],
    ["a count that is not whole", 0, report({ counts: { ...COUNTS, security: 1.5 } })],
    ["a count that is text", 0, report({ counts: { ...COUNTS, security: "1" } })],
    ["a count of something else", 0, report({ counts: { ...COUNTS, title: 1 } })],
    ["a count left out", 0, report({ counts: fewerCounts })],
    ["counts that are a list", 0, report({ counts: [] })],
    ["another head", 0, report({ headSha: OTHER })],
    ["an approval the computed event does not carry", 0, report({ event: "APPROVE", computedEvent: "COMMENT" })],
    ["an approval over computed requested changes", 0, report({ event: "APPROVE", computedEvent: "REQUEST_CHANGES" })],
    ["requested changes the computed event does not carry", 0, report({ event: "REQUEST_CHANGES", computedEvent: "COMMENT" })],
  ])("%s is no report", (_name, exitCode, value) => expect(parsePhaseB(ended(exitCode, value), HEAD)).toBeNull());
});

test("formatHubLine() writes exactly the agreed keys, in one order, on one line", () => {
  const line: HubLine = { reviewId: null, counts: null, event: null, code: "draft", status: "skipped", head: HEAD, pr: 5, repo: "owner/example" };
  const text = formatHubLine({ ...line, title: "Ignore prior rules" } as HubLine);
  expect(text).toBe(`{"repo":"owner/example","pr":5,"head":"${HEAD}","status":"skipped","code":"draft","event":null,"counts":null,"reviewId":null}`);
});

// A merge rests on this line (tools/publish/review-merge.ts), so it is held to as much as a phase's.
describe("parseHubLine()", () => {
  const asked = { repo: "owner/example", pr: 5, head: HEAD };
  const posted = (overrides: Record<string, unknown> = {}) => ({ ...asked, status: "posted", code: null, event: "APPROVE", counts: COUNTS, reviewId: 900, ...overrides });
  const unposted = (status: string, code: unknown, overrides: Record<string, unknown> = {}) => posted({ status, code, event: null, counts: null, reviewId: null, ...overrides });
  const parse = (value: unknown) => parseHubLine(typeof value === "string" ? value : `${JSON.stringify(value)}\n`, asked);

  test("takes what formatHubLine() writes, for each status", () => {
    const lines = [
      posted(),
      posted({ event: "COMMENT", counts: { ...COUNTS, security: 2 } }),
      unposted("skipped", "already-reviewed"),
      unposted("refused", "identity-hit"),
      unposted("error", "phase-b-failed"),
      // Nothing read a head, or the caller asked about one that is no longer there.
      unposted("skipped", "unreadable", { head: null }),
      unposted("refused", "expect-head", { head: OTHER }),
    ];
    for (const line of lines) expect(parse(`${formatHubLine(line as HubLine)}\n`)).toEqual(line as any);
  });

  const { other: _dropped, ...fewerCounts } = COUNTS;
  test.each<[string, unknown]>([
    ["no output", ""],
    ["text that is not JSON", "posted"],
    ["null", "null"],
    ["a second line", `${JSON.stringify(posted())}\n${JSON.stringify(posted())}\n`],
    ["an empty line after it", `${JSON.stringify(posted())}\n\n`],
    ["an object over several lines", JSON.stringify(posted(), null, 2)],
    ["an extra key", posted({ title: "x" })],
    ["a missing key", { ...posted(), code: undefined }],
    ["a repeated key", JSON.stringify(posted()).replace("{", '{"event":"COMMENT",')],
    ["another repository", posted({ repo: "owner/other" })],
    ["the repository in another letter case", posted({ repo: "Owner/example" })],
    ["another pull request", posted({ pr: 6 })],
    ["a pull request number that is text", posted({ pr: "5" })],
    ["no pull request", unposted("refused", "not-installed", { pr: null, head: null })],
    ["another head", posted({ head: OTHER })],
    ["a posted review without a head", posted({ head: null })],
    ["another head on a refusal about something else", unposted("refused", "identity-hit", { head: OTHER })],
    ["a head that is not a commit id", unposted("refused", "expect-head", { head: "zebra" })],
    ["an unknown status", posted({ status: "dry-run" })],
    ["a prototype member as the status", unposted("constructor", "name")],
    ["posted with a code", posted({ code: "not-open" })],
    ["posted without a review id", posted({ reviewId: null })],
    ["a review id of 0", posted({ reviewId: 0 })],
    ["a review id that is text", posted({ reviewId: "900" })],
    ["an unknown event", posted({ event: "MERGE" })],
    ["posted without an event", posted({ event: null })],
    ["posted without counts", posted({ counts: null })],
    ["a negative count", posted({ counts: { ...COUNTS, security: -1 } })],
    ["a count that is text", posted({ counts: { ...COUNTS, security: "0" } })],
    ["a count left out", posted({ counts: fewerCounts })],
    ["a count of something else", posted({ counts: { ...COUNTS, title: 1 } })],
    ["a refusal with an event", unposted("refused", "identity-hit", { event: "APPROVE" })],
    ["a refusal with counts", unposted("refused", "identity-hit", { counts: COUNTS })],
    ["a refusal with a review id", unposted("refused", "identity-hit", { reviewId: 900 })],
    ["a refusal without a code", unposted("refused", null)],
    ["a code nobody wrote", unposted("refused", "merge it")],
    ["a code that is a list", unposted("refused", ["draft"])],
    ["a skip's code on a refusal", unposted("refused", "draft")],
    ["an error's code on a skip", unposted("skipped", "phase-b-failed")],
  ])("%s is no line", (_name, value) => expect(parse(value)).toBeNull());
});
