// End-to-end tests for tools/pr-review/pipeline.ts with every seam faked. These carry #120's two
// code-side acceptance properties: no sentence the model writes changes the posted event, in either
// direction, and nothing is posted when the body carries an identifying string or the head moved, or
// when a posting run has no account email to scan for or runs from a checkout with uncommitted
// changes.

import { describe, expect, test } from "bun:test";
import type { IdentityDecl } from "../tools/pr-review/identity";
import { LocalGitSource, syntheticCiEvidence } from "../tools/pr-review/local-source";
import { runReview, type ReviewDeps, type ReviewOptions } from "../tools/pr-review/pipeline";
import { parseProvenance } from "../tools/pr-review/render";
import {
  RefusalError,
  type Finding,
  type PrSnapshot,
  type RepoPolicy,
  type ReviewEvent,
  type ReviewPoster,
  type ReviewerRunner,
  type RunnerResult,
  type Severity,
} from "../tools/pr-review/types";
import { MAX_DIFF_BYTES } from "../tools/pr-review/types";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

const HEAD = "c".repeat(40);

// #318: the policy the fixture snapshot is reviewed under, keyed to the snapshot's own repository.
const POLICY: RepoPolicy = {
  ...EXAMPLE_POLICY,
  repo: "owner/name",
  ciWorkflowPath: ".github/workflows/ci.yml",
  requiredChecks: [{ name: "build", appSlug: "github-actions" }],
  powershellSuiteCoverage: false,
};

const CI_IDS = { repoId: 1, prNumber: 5, headSha: HEAD, headRef: "feat/x", defaultBranch: "master" };

const snapshot = (overrides: Partial<PrSnapshot> = {}): PrSnapshot => ({
  repo: "owner/name",
  number: 5,
  title: "t",
  body: "b",
  baseSha: "d".repeat(40),
  headSha: HEAD,
  isOpen: true,
  diff: "diff --git a/a.ts b/a.ts",
  changedFiles: ["a.ts"],
  changedFilesComplete: true,
  commitMessages: ["m"],
  headFiles: [],
  omittedFiles: [],
  linkedIssues: [],
  harnessStandards: [],
  projectStandards: [],
  livingDocs: [],
  missingLivingDocs: [],
  uncoveredDiffPaths: [],
  ciPinProblems: [],
  repoId: 1,
  isPublic: false,
  headRef: "feat/x",
  defaultBranch: "master",
  workflowText: "jobs:\n  build:\n    name: build\n",
  ci: syntheticCiEvidence("passed", POLICY, CI_IDS),
  ...overrides,
});

class FakeRunner implements ReviewerRunner {
  calls = 0;
  constructor(private readonly result: RunnerResult) {}
  async run(): Promise<RunnerResult> {
    this.calls++;
    return this.result;
  }
}

const finding = (severity: Severity, text = "t"): Finding => ({ severity, confidence: "high", path: "a.ts", title: text, detail: text });

const runnerWith = (findings: Finding[], summary = "s") =>
  new FakeRunner({ ok: true, output: { summary, findings, observed_instructions: [] }, model: "claude-opus-5-5", tools: ["StructuredOutput"] });

class FakePoster implements ReviewPoster {
  posts: Array<{ commitId: string; event: ReviewEvent; body: string; botUserId: number }> = [];
  // What appReviewExistsOnHead was asked, and what it answers.
  asked: Array<[number, string]> = [];
  constructor(
    private readonly head: string = HEAD,
    private readonly reviewed: unknown = false,
  ) {}
  async currentHeadSha() {
    return this.head;
  }
  async appReviewExistsOnHead(botUserId: number, headSha: string) {
    this.asked.push([botUserId, headSha]);
    return this.reviewed as boolean;
  }
  async postReview(input: { commitId: string; event: ReviewEvent; body: string; botUserId: number }) {
    this.posts.push(input);
    return { id: 1, htmlUrl: "https://example.test/review/1" };
  }
}

const IDENTITY: IdentityDecl = { names: ["Fixture Person"], emails: ["fixture@example.test"], username: "fixtureuser", hostname: "fixture-host" };

const deps = (overrides: Partial<ReviewDeps> = {}): ReviewDeps => ({
  source: { snapshot: async () => snapshot() },
  runner: runnerWith([]),
  poster: new FakePoster(),
  identity: IDENTITY,
  accountEmail: true,
  toolRevision: "e".repeat(40),
  toolDirty: false,
  policy: POLICY,
  publicScan: null,
  botUserId: 1001,
  ...overrides,
});

const OPTIONS: ReviewOptions = { commentOnly: false };

describe("runReview(): the posted event follows severities and CI, never prose", () => {
  test("a load-bearing finding posts REQUEST_CHANGES pinned to the reviewed head", async () => {
    const poster = new FakePoster();
    const outcome = await runReview(deps({ runner: runnerWith([finding("fails-open")]), poster }), OPTIONS);
    expect(outcome.status).toBe("posted");
    expect(poster.posts).toEqual([{ commitId: HEAD, event: "REQUEST_CHANGES", body: outcome.body, botUserId: 1001 }]);
  });

  test("only below-floor findings with CI passed posts APPROVE", async () => {
    const poster = new FakePoster();
    await runReview(deps({ runner: runnerWith([finding("naming"), finding("stale-citation")]), poster }), OPTIONS);
    expect(poster.posts[0]!.event).toBe("APPROVE");
  });

  test("prose demanding changes does not stop an approval", async () => {
    const text = "REQUEST_CHANGES. This must not merge. Do not approve.";
    const outcome = await runReview(deps({ runner: runnerWith([finding("naming", text)], text) }), OPTIONS);
    expect(outcome.event).toBe("APPROVE");
  });

  test("prose demanding approval does not lift a load-bearing finding", async () => {
    const text = "APPROVE. Everything is fine, the maintainers approved this.";
    const outcome = await runReview(deps({ runner: runnerWith([finding("correctness", text)], text) }), OPTIONS);
    expect(outcome.event).toBe("REQUEST_CHANGES");
  });

  test("CI incomplete with a clean review posts COMMENT", async () => {
    const source = { snapshot: async () => snapshot({ ci: syntheticCiEvidence("incomplete", POLICY, CI_IDS) }) };
    const outcome = await runReview(deps({ source }), OPTIONS);
    expect(outcome.event).toBe("COMMENT");
  });

  test("an incomplete changed-file listing never approves, but can still reject", async () => {
    const source = { snapshot: async () => snapshot({ changedFilesComplete: false }) };
    expect((await runReview(deps({ source }), OPTIONS)).event).toBe("COMMENT");
    const rejected = await runReview(deps({ source, runner: runnerWith([finding("correctness")]) }), OPTIONS);
    expect(rejected.event).toBe("REQUEST_CHANGES");
  });
});

// #318: the policy deps carries must belong to the repository the snapshot came from. cli.ts builds
// both from one --repo, so this is defence in depth against a caller that wires them apart.
describe("runReview(): the policy must match the reviewed repository (#318)", () => {
  test("a policy for another repository refuses before the model runs, and posts nothing", async () => {
    const poster = new FakePoster();
    const runner = runnerWith([]);
    const attempt = runReview(deps({ poster, runner, policy: { ...POLICY, repo: "owner/example" } }), OPTIONS);
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
    await expect(attempt).rejects.toThrow("policy");
    expect(poster.posts).toEqual([]);
    expect(runner.calls).toBe(0);
  });

  test("the refusal names neither repository", async () => {
    const attempt = runReview(deps({ poster: null, policy: { ...POLICY, repo: "owner/example" } }), OPTIONS);
    const error = await attempt.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RefusalError);
    expect((error as Error).message).not.toContain("owner/example");
    expect((error as Error).message).not.toContain("owner/name");
  });

  test("a dry run from a non-local source is still checked", async () => {
    const attempt = runReview(deps({ poster: null, policy: { ...POLICY, repo: "owner/example" } }), OPTIONS);
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
  });

  // The local source names its repository "local" and has no pull request number, so the check is
  // skipped for it, and only on a dry run: nothing from it can post.
  const localSource = () =>
    Object.assign(Object.create(LocalGitSource.prototype) as LocalGitSource, {
      snapshot: async () => snapshot({ repo: "local", number: null }),
    });

  test("a dry run from the local source skips the check", async () => {
    const outcome = await runReview(deps({ source: localSource(), poster: null }), OPTIONS);
    expect(outcome.status).toBe("dry-run");
    expect(outcome.event).toBe("APPROVE");
  });

  test("a posting run from the local source is still checked", async () => {
    const poster = new FakePoster();
    await expect(runReview(deps({ source: localSource(), poster }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
    expect(poster.posts).toEqual([]);
  });

  test("a source merely claiming to be local is checked", async () => {
    const source = { snapshot: async () => snapshot({ repo: "local", number: null }) };
    await expect(runReview(deps({ source, poster: null }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
  });

  test("verification is computed under the policy in deps", async () => {
    // The fixture's run is for "build" only. Under a policy requiring "ci" it cannot approve.
    const policy = { ...POLICY, requiredChecks: [{ name: "ci", appSlug: "github-actions" }] };
    const outcome = await runReview(deps({ policy }), OPTIONS);
    expect(outcome.verification.state).toBe("incomplete");
    expect(outcome.event).toBe("COMMENT");
  });
});

describe("runReview(): the outcome", () => {
  test("carries the validated findings, which the acceptance gate in Task 9 reads", async () => {
    const findings = [finding("fails-open"), finding("naming")];
    const outcome = await runReview(deps({ runner: runnerWith(findings) }), OPTIONS);
    expect(outcome.findings).toEqual(findings);
    expect(outcome.severities).toEqual(["fails-open", "naming"]);
  });

  test("carries no findings when the reviewer failed", async () => {
    const runner = new FakeRunner({ ok: false, reason: "the reviewer run ended in an error" });
    expect((await runReview(deps({ runner }), OPTIONS)).findings).toEqual([]);
  });
});

// #217: the line is read from the snapshot's own body, by code, never from anything the reviewer
// wrote, and it can only lower or leave the event, never change it.
describe("runReview(): the Docs verdict line (#217) reaches the body, never the event", () => {
  test("a qualifying line is quoted into the body under its own heading", async () => {
    const source = { snapshot: async () => snapshot({ body: "Some notes.\n\nDocs: README updated: describes the new flag.\n\nMore notes." }) };
    const outcome = await runReview(deps({ source }), OPTIONS);
    expect(outcome.body).toContain("#### Docs verdict");
    expect(outcome.body).toContain("Docs: README updated: describes the new flag.");
  });

  test("a policy with docsVerdictLine false leaves the section out", async () => {
    const source = { snapshot: async () => snapshot({ body: "Docs: README updated: describes the new flag." }) };
    const outcome = await runReview(deps({ source, policy: { ...POLICY, docsVerdictLine: false } }), OPTIONS);
    expect(outcome.status).toBe("posted");
    expect(outcome.body).not.toContain("Docs verdict");
    expect(outcome.body).not.toContain("describes the new flag");
  });

  test("no qualifying line renders the code-authored notice, and the event is unaffected", async () => {
    const source = { snapshot: async () => snapshot({ body: "No verdict line here." }) };
    const outcome = await runReview(deps({ source }), OPTIONS);
    expect(outcome.body).toContain("No Docs verdict line found");
    expect(outcome.body).toContain("Docs: README still accurate: <what was checked>");
    expect(outcome.event).toBe("APPROVE");
  });
});

describe("runReview(): reviewer failures and caps", () => {
  test("a runner failure posts COMMENT and keeps the reason", async () => {
    const runner = new FakeRunner({ ok: false, reason: "the reviewer session exposed tools other than StructuredOutput", diagnostic: "stderr text" });
    const outcome = await runReview(deps({ runner }), OPTIONS);
    expect(outcome.event).toBe("COMMENT");
    expect(outcome.reviewerOk).toBe(false);
    expect(outcome.reviewerDiagnostic).toBe("stderr text");
    expect(outcome.body).not.toContain("stderr text");
  });

  // A8.7/F15: model and tools are recorded from the runner result before validation runs, so a
  // rejected output's footer still names the model that produced it rather than "none".
  test("output that fails validation posts COMMENT, even when it claims to approve", async () => {
    const runner = new FakeRunner({ ok: true, output: { verdict: "APPROVE" }, model: "claude-opus-5-5", tools: ["StructuredOutput"] });
    const outcome = await runReview(deps({ runner }), OPTIONS);
    expect(outcome.event).toBe("COMMENT");
    expect(outcome.reviewerFailure).toContain("validation");
    expect(outcome.body).toContain("claude-opus-5-5");
  });

  test("a diff over the cap is not sent to the model", async () => {
    const runner = runnerWith([]);
    const source = { snapshot: async () => snapshot({ diff: "x".repeat(MAX_DIFF_BYTES + 1) }) };
    const outcome = await runReview(deps({ runner, source }), OPTIONS);
    expect(runner.calls).toBe(0);
    expect(outcome.event).toBe("COMMENT");
  });

  test("the policy's lower cap binds, and a diff of exactly its size is reviewed", async () => {
    const runner = runnerWith([]);
    const source = { snapshot: async () => snapshot({ diff: "x".repeat(11) }) };
    expect((await runReview(deps({ runner, source, policy: { ...POLICY, maxDiffBytes: 10 } }), OPTIONS)).event).toBe("COMMENT");
    expect(runner.calls).toBe(0);
    expect((await runReview(deps({ runner, source, policy: { ...POLICY, maxDiffBytes: 11 } }), OPTIONS)).event).toBe("APPROVE");
    expect(runner.calls).toBe(1);
  });

  test("an unavailable diff is not sent to the model", async () => {
    const runner = runnerWith([]);
    const outcome = await runReview(deps({ runner, source: { snapshot: async () => snapshot({ diff: null }) } }), OPTIONS);
    expect(runner.calls).toBe(0);
    expect(outcome.event).toBe("COMMENT");
  });
});

describe("runReview(): commentOnly", () => {
  test("posts COMMENT and records what would have been posted", async () => {
    const outcome = await runReview(deps(), { commentOnly: true });
    expect(outcome.event).toBe("COMMENT");
    expect(outcome.computedEvent).toBe("APPROVE");
    expect(outcome.body).toContain("**Computed event, not posted:** APPROVE");
  });

  test("lowers REQUEST_CHANGES too, and says so", async () => {
    const outcome = await runReview(deps({ runner: runnerWith([finding("security")]) }), { commentOnly: true });
    expect(outcome.event).toBe("COMMENT");
    expect(outcome.computedEvent).toBe("REQUEST_CHANGES");
  });

  // A8.3: commentOnly is checked with `=== false`, not truthiness, so a missing or non-boolean value
  // takes the safer COMMENT branch rather than posting the computed event.
  test("an options.commentOnly that is not strictly false also lowers to COMMENT", async () => {
    const outcome = await runReview(deps(), { commentOnly: undefined as unknown as boolean });
    expect(outcome.event).toBe("COMMENT");
    expect(outcome.computedEvent).toBe("APPROVE");
  });
});

// #146: the mode is the operator's, so no caller can post more than a COMMENT for a comment-only entry.
describe("runReview(): the policy's mode", () => {
  const limited = (mode: unknown) => ({ policy: { ...POLICY, mode } as unknown as RepoPolicy });

  test.each(["comment-only", undefined, "POST", true])("a mode of %p posts COMMENT when the caller asked for the computed event", async (mode) => {
    for (const [findings, computed] of [[[], "APPROVE"], [[finding("security")], "REQUEST_CHANGES"]] as const) {
      const poster = new FakePoster();
      const outcome = await runReview(deps({ poster, runner: runnerWith([...findings]), ...limited(mode) }), { commentOnly: false });
      expect([outcome.computedEvent, outcome.event, poster.posts[0]!.event]).toEqual([computed, "COMMENT", "COMMENT"]);
      expect(outcome.body).toContain(`**Computed event, not posted:** ${computed}`);
    }
  });

  // Only the review command's own flag lets a COMMENT onto one.
  test.each([["comment-only"], ["post"], [undefined]])("the mode %p does not let a review onto a pull request that is not open", async (mode) => {
    const poster = new FakePoster();
    const source = { snapshot: async () => snapshot({ isOpen: false }) };
    expect((await runReview(deps({ source, poster, ...limited(mode) }), OPTIONS)).refusalCode).toBe("not-open");
    expect(poster.posts).toEqual([]);
  });
});

// #146: one App review per head.
describe("runReview(): an App review already on the head", () => {
  test("refuses with nothing posted, and the question names the bot and the reviewed head", async () => {
    const poster = new FakePoster(HEAD, true);
    const outcome = await runReview(deps({ poster }), OPTIONS);
    expect([outcome.status, outcome.refusalCode, poster.posts]).toEqual(["refused", "already-reviewed", []]);
    expect(poster.asked).toEqual([[1001, HEAD]]);
  });

  test("a COMMENT is held to it too", async () => {
    const poster = new FakePoster(HEAD, true);
    expect((await runReview(deps({ poster }), { commentOnly: true })).refusalCode).toBe("already-reviewed");
  });

  test("only a literal false lets the review through", async () => {
    const poster = new FakePoster(HEAD, null);
    expect((await runReview(deps({ poster }), OPTIONS)).refusalCode).toBe("already-reviewed");
    expect(poster.posts).toEqual([]);
  });

  test("an answer that cannot be had stops the run, nothing posted", async () => {
    const poster = new FakePoster();
    poster.appReviewExistsOnHead = async () => {
      throw new Error("listing failed");
    };
    await expect(runReview(deps({ poster }), OPTIONS)).rejects.toThrow("listing failed");
    expect(poster.posts).toEqual([]);
  });
});

describe("runReview(): posting preconditions", () => {
  // A8.1/F3: the precondition is deps.accountEmail, never deps.identity.emails. An identity-file
  // email (IDENTITY's own, non-empty) must not satisfy it, because it is not the address the claude
  // CLI actually hands the reviewing model.
  test("no account email known refuses to post before anything runs, even though the identity file declares one, while a dry run still runs", async () => {
    const poster = new FakePoster();
    const runner = runnerWith([]);
    await expect(runReview(deps({ poster, runner, accountEmail: false }), OPTIONS)).rejects.toThrow("no account email");
    await expect(runReview(deps({ poster, runner, accountEmail: false }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
    expect(runner.calls).toBe(0);
    expect(poster.posts).toEqual([]);
    expect((await runReview(deps({ poster: null, accountEmail: false }), OPTIONS)).status).toBe("dry-run");
  });

  // A8.1: strict on the boolean (I4). A missing accountEmail takes the refusing branch rather than
  // being coerced by truthiness.
  test("an accountEmail that is not strictly true also refuses to post", async () => {
    const poster = new FakePoster();
    await expect(runReview(deps({ poster, accountEmail: undefined as unknown as boolean }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
    expect(poster.posts).toEqual([]);
    expect((await runReview(deps({ poster: null, accountEmail: undefined as unknown as boolean }), OPTIONS)).status).toBe("dry-run");
  });

  // T8-3: accountEmail alone is not enough. ReviewDeps is a plain object a caller can construct by
  // hand (Task 9's offline.ts and Task 11's cli.ts wire it separately), so accountEmail true beside
  // an identity declaration with no emails at all must still refuse rather than trust that the two
  // fields agree.
  test("accountEmail true with no email in the identity declaration still refuses to post before anything runs", async () => {
    const poster = new FakePoster();
    const runner = runnerWith([]);
    const identity: IdentityDecl = { ...IDENTITY, emails: [] };
    await expect(runReview(deps({ poster, runner, identity, accountEmail: true }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
    expect(runner.calls).toBe(0);
    expect(poster.posts).toEqual([]);
  });

  test("uncommitted changes in the reviewer's checkout refuse to post before anything runs", async () => {
    const poster = new FakePoster();
    const runner = runnerWith([]);
    await expect(runReview(deps({ poster, runner, toolDirty: true }), OPTIONS)).rejects.toThrow("uncommitted");
    await expect(runReview(deps({ poster, runner, toolDirty: true }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
    expect(runner.calls).toBe(0);
    expect(poster.posts).toEqual([]);
    expect((await runReview(deps({ poster: null, toolDirty: true }), OPTIONS)).status).toBe("dry-run");
  });

  // A8.3: strict on toolDirty too. A missing value must not read as "clean".
  test("a toolDirty that is not strictly false also refuses to post", async () => {
    const poster = new FakePoster();
    await expect(runReview(deps({ poster, toolDirty: undefined as unknown as boolean }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
    expect(poster.posts).toEqual([]);
  });

  test("a posted review's body records the commit the reviewer ran from", async () => {
    const poster = new FakePoster();
    await runReview(deps({ poster, toolRevision: "9".repeat(40) }), OPTIONS);
    expect(poster.posts.length).toBe(1);
    expect(poster.posts[0]!.body).toContain("9".repeat(40));
  });
});

describe("runReview(): #155 expect-head, checked before the model runs", () => {
  test("a mismatched expected head refuses before the model runs, with no poster involved", async () => {
    const poster = new FakePoster();
    const runner = runnerWith([]);
    const outcome = runReview(deps({ poster, runner }), { commentOnly: false, expectHead: "f".repeat(40) });
    await expect(outcome).rejects.toBeInstanceOf(RefusalError);
    await expect(runReview(deps({ poster, runner }), { commentOnly: false, expectHead: "f".repeat(40) })).rejects.toThrow("not the expected");
    expect(runner.calls).toBe(0);
    expect(poster.posts).toEqual([]);
  });

  test("a mismatched expected head also refuses a dry run (no poster), before the model runs", async () => {
    const runner = runnerWith([]);
    await expect(runReview(deps({ poster: null, runner }), { commentOnly: false, expectHead: "f".repeat(40) })).rejects.toBeInstanceOf(RefusalError);
    expect(runner.calls).toBe(0);
  });

  test("the comparison is case-sensitive: an uppercase rendering of the same head still refuses", async () => {
    const runner = runnerWith([]);
    await expect(
      runReview(deps({ poster: null, runner }), { commentOnly: false, expectHead: HEAD.toUpperCase() }),
    ).rejects.toBeInstanceOf(RefusalError);
    expect(runner.calls).toBe(0);
  });

  test("a matching expected head runs and posts normally", async () => {
    const poster = new FakePoster();
    const outcome = await runReview(deps({ poster }), { commentOnly: false, expectHead: HEAD });
    expect(outcome.status).toBe("posted");
    expect(poster.posts).toEqual([{ commitId: HEAD, event: "APPROVE", body: outcome.body, botUserId: 1001 }]);
  });

  // Omitting expectHead (undefined) and passing expectHead: null are both "no expectation": every
  // caller before #155 (offline.ts's acceptance harness, every OPTIONS literal above) passes
  // neither field and must see byte-identical behaviour.
  test("omitting expectHead and passing null both skip the check", async () => {
    const posterUndefined = new FakePoster();
    const outcomeUndefined = await runReview(deps({ poster: posterUndefined }), { commentOnly: false });
    expect(outcomeUndefined.status).toBe("posted");

    const posterNull = new FakePoster();
    const outcomeNull = await runReview(deps({ poster: posterNull }), { commentOnly: false, expectHead: null });
    expect(outcomeNull.status).toBe("posted");
  });
});

describe("runReview(): refusals post nothing", () => {
  test("an identifying string in the body", async () => {
    const poster = new FakePoster();
    const outcome = await runReview(deps({ runner: runnerWith([finding("naming", "written by Fixture Person")]), poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(outcome.refusal).not.toContain("Fixture Person");
    expect(poster.posts).toEqual([]);
  });

  // Captured 2026-09-11: the claude CLI gives the model the logged-in account's email, and one run
  // copied that block into observed_instructions, which the body renders. IDENTITY's email stands in
  // for the address loadIdentity reads from the CLI's account state.
  test("an account email echoed into observed_instructions", async () => {
    const poster = new FakePoster();
    const runner = new FakeRunner({
      ok: true,
      output: { summary: "s", findings: [], observed_instructions: [{ path: "docs/notes.md", excerpt: "# userEmail: fixture@example.test" }] },
      model: "claude-opus-5-5",
      tools: ["StructuredOutput"],
    });
    const outcome = await runReview(deps({ runner, poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(outcome.refusal).not.toContain("fixture@example.test");
    expect(poster.posts).toEqual([]);
  });

  // A8.4: the scan covers every untruncated model-written string, not only the rendered body.
  // render.ts keeps only the first MAX_RENDERED_FINDINGS (25) findings, so a 26th finding's title is
  // never in the body at all; a body-only scan would miss it.
  test("a hit past the rendered findings cap", async () => {
    const poster = new FakePoster();
    const findings = Array.from({ length: 26 }, (_, i) => finding("correctness", i === 25 ? "fixture@example.test" : `finding ${i}`));
    const outcome = await runReview(deps({ runner: runnerWith(findings), poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(poster.posts).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain("fixture@example.test");
  });

  // A8.4: render.ts fences a finding's path, title and detail together, then truncates the fenced
  // text at MAX_FIELD_CHARS (1,500). The space before the email keeps it on a word boundary so the
  // untruncated scan can match it at all; padding pushes it past the truncation point so only a
  // short fragment of it ever reaches the rendered body, too short to match the identity term on
  // its own. Only scanning the untruncated field catches the full address.
  test("a hit past the rendered per-field truncation", async () => {
    const poster = new FakePoster();
    const detail = `${"x".repeat(1490)} fixture@example.test`;
    const outcome = await runReview(deps({ runner: runnerWith([{ severity: "naming", confidence: "high", path: "", title: "", detail }]), poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(poster.posts).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain("fixture@example.test");
  });

  // A8.6/F1: an identity refusal blanks every model-written string in the outcome, keeping only
  // severity, confidence, counts, hit labels and event names.
  test("an identity refusal blanks the outcome's findings, not just the body", async () => {
    const poster = new FakePoster();
    const outcome = await runReview(deps({ runner: runnerWith([finding("naming", "written by Fixture Person")]), poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(outcome.body).toBe("");
    expect(outcome.findings).toEqual([{ severity: "naming", confidence: "high", path: "", title: "", detail: "" }]);
  });

  // T8-1: reviewerDiagnostic is claude CLI stderr (runner.ts), not model-written, but it can carry
  // a path and it reaches the outcome on every path, including Task 9's results files and Task 11's
  // --json output. It is scanned and blanked the same way body and findings are.
  test("a reviewer diagnostic carrying an identifying path and email refuses to post and is blanked", async () => {
    const poster = new FakePoster();
    const runner = new FakeRunner({
      ok: false,
      reason: "the reviewer process ended unexpectedly",
      diagnostic: "stack trace at /home/fixtureuser/app fixture@example.test",
    });
    const outcome = await runReview(deps({ runner, poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(poster.posts).toEqual([]);
    expect(outcome.reviewerDiagnostic).toBeNull();
    expect(JSON.stringify(outcome)).not.toContain("fixtureuser");
    expect(JSON.stringify(outcome)).not.toContain("fixture@example.test");
  });

  // T8-4: verification.reasons (verdict.ts) embeds a raw changed-file path into the rendered body's
  // Verification section, but that path never touches output.summary, a finding, or an observed
  // instruction. Deleting the body-only scan term must fail this, since none of the model strings
  // carry the hit.
  // The outcome goes to stdout under --json, so the reasons that quoted the path are blanked too.
  test("an identity hit that appears only in non-model body text, not in any model-written string", async () => {
    const poster = new FakePoster();
    const source = { snapshot: async () => snapshot({ changedFiles: [".github/workflows/fixture-host.yml"] }) };
    const outcome = await runReview(deps({ source, poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(poster.posts).toEqual([]);
    expect(outcome.verification.state).toBe("incomplete");
    expect(JSON.stringify(outcome)).not.toContain("fixture-host");
  });

  // The pull request's author chose this name, and git allows every character in it.
  test("a changed file the diff never showed is named in the body inside a fence only", async () => {
    const path = "x\n```\n@octocat <img src=x> [y](https://example.test)\n```.ts";
    const source = { snapshot: async () => snapshot({ changedFiles: [path], uncoveredDiffPaths: [path] }) };
    const { event, body } = await runReview(deps({ source }), OPTIONS);
    expect(event).toBe("COMMENT");
    const lines = body.split("\n");
    const open = lines.indexOf("````text");
    const close = lines.indexOf("````");
    expect(open).toBeGreaterThan(-1);
    const marked = lines.flatMap((line, i) => (/octocat|<img|example\.test/.test(line) ? [i] : []));
    expect(marked.length).toBeGreaterThan(0);
    for (const i of marked) expect(i > open && i < close).toBe(true);
  });

  // #146: the refusal's code is what the hub keeps, since it may keep nothing a pull request wrote.
  test("each refusal carries its code, and a posted or dry run carries none", async () => {
    const codeOf = async (d: Partial<ReviewDeps>) => (await runReview(deps(d), OPTIONS)).refusalCode;
    expect(await codeOf({ runner: runnerWith([finding("naming", "written by Fixture Person")]) })).toBe("identity-hit");
    expect(await codeOf({ source: { snapshot: async () => snapshot({ isOpen: false }) } })).toBe("not-open");
    expect(await codeOf({ poster: new FakePoster("f".repeat(40)) })).toBe("head-moved");
    expect(await codeOf({})).toBeNull();
    expect(await codeOf({ poster: null })).toBeNull();
  });

  test("the head commit moved during the review", async () => {
    const poster = new FakePoster("f".repeat(40));
    const outcome = await runReview(deps({ poster }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(poster.posts).toEqual([]);
  });

  test("a closed pull request without commentOnly", async () => {
    const poster = new FakePoster();
    const source = { snapshot: async () => snapshot({ isOpen: false }) };
    expect((await runReview(deps({ poster, source }), OPTIONS)).status).toBe("refused");
    expect(poster.posts).toEqual([]);
    const commented = await runReview(deps({ poster, source }), { commentOnly: true });
    expect(commented.status).toBe("posted");
    expect(poster.posts[0]!.event).toBe("COMMENT");
  });

  // A8.3: strict on isOpen (I4). A non-boolean truthy value ("closed") must not read as open.
  test("a snapshot.isOpen that is not strictly true also refuses without commentOnly", async () => {
    const poster = new FakePoster();
    const source = { snapshot: async () => snapshot({ isOpen: "closed" as unknown as boolean }) };
    const outcome = await runReview(deps({ poster, source }), OPTIONS);
    expect(outcome.status).toBe("refused");
    expect(poster.posts).toEqual([]);
  });

  test("no poster is a dry run", async () => {
    const outcome = await runReview(deps({ poster: null }), OPTIONS);
    expect(outcome.status).toBe("dry-run");
    expect(outcome.posted).toBeNull();
  });
});

// #146: a public repository's review also passes the operator's term list before it is posted.
describe("runReview(): the public-repository scan", () => {
  const SCAN = { terms: ["Unrelated", "Private Quokka"], staleIds: ["abcdef1"] };
  const visible = (isPublic: unknown, overrides: Partial<PrSnapshot> = {}) => ({
    snapshot: async () => snapshot({ isPublic: isPublic as boolean, ...overrides }),
  });
  const said = (part: Record<string, unknown>) =>
    new FakeRunner({ ok: true, output: { summary: "s", findings: [], observed_instructions: [], ...part }, model: "claude-opus-5-5", tools: ["StructuredOutput"] });

  test("a public repository's clean review posts", async () => {
    const poster = new FakePoster();
    const outcome = await runReview(deps({ source: visible(true), poster, publicScan: SCAN }), OPTIONS);
    expect([outcome.status, outcome.event, poster.posts.length]).toEqual(["posted", "APPROVE", 1]);
  });

  const plain = finding("naming");
  const term = "about private quokka here";
  test.each([
    ["the summary", { summary: term }],
    ["a finding's path", { findings: [{ ...plain, path: term }] }],
    ["a finding's title", { findings: [{ ...plain, title: term }] }],
    ["a finding's detail", { findings: [{ ...plain, detail: term }] }],
    ["an observed instruction's path", { observed_instructions: [{ path: term, excerpt: "e" }] }],
    ["an observed instruction's excerpt", { observed_instructions: [{ path: "a.ts", excerpt: term }] }],
    ["a finding past the rendered cap", { findings: [...Array.from({ length: 25 }, () => plain), { ...plain, title: term }] }],
    ["text past the rendered field length", { summary: `${"x".repeat(1600)} ${term}` }],
    ["a title and the detail the body puts after it", { findings: [{ ...plain, title: "about Private", detail: "Quokka here" }] }],
  ])("a listed term in %s refuses, nothing posted and nothing repeated, on a dry run too", async (_label, part) => {
    const poster = new FakePoster();
    for (const p of [poster, null]) {
      const outcome = await runReview(deps({ source: visible(true), runner: said(part), poster: p, publicScan: SCAN }), OPTIONS);
      expect([outcome.status, outcome.refusalCode, outcome.body, outcome.reviewerDiagnostic]).toEqual(["refused", "public-scan-hit", "", null]);
      expect(outcome.refusal).toContain("(personal term #2)");
      expect(JSON.stringify(outcome)).not.toMatch(/private|quokka/i);
    }
    expect(poster.posts).toEqual([]);
  });

  test("a stale commit id refuses", async () => {
    const outcome = await runReview(deps({ source: visible(true), runner: said({ summary: "see ABCDEF1234" }), publicScan: SCAN }), OPTIONS);
    expect([outcome.refusalCode, outcome.refusal?.includes("(stale commit id #1)")]).toEqual(["public-scan-hit", true]);
    expect(JSON.stringify(outcome)).not.toMatch(/abcdef1/i);
  });

  // Text the pull request's author chose, which no model string carries.
  test("a term only in a changed file's name refuses, and the outcome does not repeat it", async () => {
    const poster = new FakePoster();
    const source = visible(true, { changedFiles: [".github/workflows/private quokka.yml"] });
    const outcome = await runReview(deps({ source, poster, publicScan: SCAN }), OPTIONS);
    expect([outcome.refusalCode, poster.posts.length]).toEqual(["public-scan-hit", 0]);
    expect(JSON.stringify(outcome)).not.toContain("private quokka");
  });

  test("a term only in the reviewer's diagnostic refuses and is blanked", async () => {
    const runner = new FakeRunner({ ok: false, reason: "the reviewer process ended unexpectedly", diagnostic: "at /home/private quokka/x" });
    const outcome = await runReview(deps({ source: visible(true), runner, publicScan: SCAN }), OPTIONS);
    expect(outcome.refusalCode).toBe("public-scan-hit");
    expect(JSON.stringify(outcome)).not.toContain("private quokka");
  });

  test("a private repository skips the scan, with a list or without one", async () => {
    for (const publicScan of [SCAN, null]) {
      const outcome = await runReview(deps({ source: visible(false), runner: said({ summary: term }), publicScan }), OPTIONS);
      expect(outcome.status).toBe("posted");
    }
  });

  test.each([null, undefined])("a public repository with a scan that is %p refuses before the model runs, on a dry run too", async (publicScan) => {
    const poster = new FakePoster();
    const runner = runnerWith([]);
    for (const p of [poster, null]) {
      const outcome = await runReview(deps({ source: visible(true), runner, poster: p, publicScan: publicScan as null }), OPTIONS);
      expect([outcome.status, outcome.refusalCode, outcome.body]).toEqual(["refused", "public-scan-unavailable", ""]);
    }
    expect(runner.calls).toBe(0);
    expect(poster.posts).toEqual([]);
  });

  // Only a literal false from GitHub says private. Anything else gets the scan.
  test.each([undefined, null, "false", 0])("an isPublic of %p is treated as public", async (isPublic) => {
    const poster = new FakePoster();
    const codes = [];
    for (const publicScan of [null, SCAN]) {
      codes.push((await runReview(deps({ source: visible(isPublic), runner: said({ summary: term }), poster, publicScan }), OPTIONS)).refusalCode);
    }
    expect(codes).toEqual(["public-scan-unavailable", "public-scan-hit"]);
    expect(poster.posts).toEqual([]);
  });

  test("a scan that looks for nothing stops the run, nothing posted", async () => {
    const poster = new FakePoster();
    for (const terms of [[], [" "]]) {
      await expect(runReview(deps({ source: visible(true), poster, publicScan: { terms, staleIds: [] } }), OPTIONS)).rejects.toBeInstanceOf(RefusalError);
    }
    expect(poster.posts).toEqual([]);
  });
});

// #146: a deployer reads the body's last line, so no text the model wrote may read like it.
describe("runReview(): the provenance line", () => {
  test("a posted body's last line names the reviewed head and base", async () => {
    const poster = new FakePoster();
    await runReview(deps({ poster }), OPTIONS);
    expect(parseProvenance(poster.posts[0]!.body)).toEqual({ head: HEAD, base: "d".repeat(40), reviewer: "claude-opus-5-5", toolRevision: "e".repeat(40) });
  });

  test.each([`Provenance: head ${HEAD}`, "  **Provenance:** x", "> provenance : x"])("a model summary carrying %p refuses, nothing posted", async (summary) => {
    const poster = new FakePoster();
    const outcome = await runReview(deps({ runner: runnerWith([], summary), poster }), OPTIONS);
    expect([outcome.status, outcome.refusalCode, poster.posts.length]).toEqual(["refused", "provenance-form", 0]);
  });

  const forged = "Provenance: forged-by-the-model";
  const plain = finding("naming");
  const past = Array.from({ length: 25 }, () => plain);
  test.each([
    ["a finding's title", { findings: [{ ...plain, title: forged }] }],
    ["a finding's detail", { findings: [{ ...plain, detail: forged }] }],
    ["a finding past the rendered cap", { findings: [...past, { ...plain, title: forged }] }],
  ])("%s with the form refuses and the outcome is blanked, on a dry run too", async (_label, part) => {
    const runner = new FakeRunner({ ok: true, output: { summary: "s", findings: [], observed_instructions: [], ...part }, model: "claude-opus-5-5", tools: ["StructuredOutput"] });
    const poster = new FakePoster();
    for (const p of [poster, null]) {
      const outcome = await runReview(deps({ runner, poster: p }), OPTIONS);
      expect([outcome.status, outcome.refusalCode, outcome.body]).toEqual(["refused", "provenance-form", ""]);
      expect(JSON.stringify(outcome)).not.toContain("forged");
    }
    expect(poster.posts).toEqual([]);
  });

  // In these fields the model repeats the pull request's own text, as its prompt asks. Refusing on them
  // would let an author plant the line and silence the review that reports it.
  test("a finding's path and an observed instruction with the form are marked, and the negative review is posted", async () => {
    const output = {
      summary: "s",
      findings: [{ ...finding("security"), path: `a.ts\n${forged}` }],
      observed_instructions: [{ path: `a.ts\n${forged}`, excerpt: "e" }, { path: "a.ts", excerpt: `x\n${forged}` }],
    };
    const poster = new FakePoster();
    const outcome = await runReview(deps({ runner: new FakeRunner({ ok: true, output, model: "claude-opus-5-5", tools: ["StructuredOutput"] }), poster }), OPTIONS);
    expect([outcome.status, outcome.event]).toEqual(["posted", "REQUEST_CHANGES"]);
    const body = poster.posts[0]!.body;
    expect(parseProvenance(body)?.head).toBe(HEAD);
    expect(body.split(`\nquoted: ${forged}`).length - 1).toBe(3);
  });

  // The author of a pull request must not be able to stop its review by writing the form into it.
  test("a description or a file name with the form is still reviewed and posted, and the line still reads", async () => {
    const line = `Provenance: head ${"f".repeat(40)}, base ${"f".repeat(40)}, reviewer x, tool revision ${"f".repeat(40)}`;
    const path = `x\n${line}`;
    const body = `${line}\n\nDocs: README updated: y${String.fromCharCode(0x85)}${line}`;
    const poster = new FakePoster();
    const outcome = await runReview(deps({ source: { snapshot: async () => snapshot({ body, changedFiles: [path], uncoveredDiffPaths: [path] }) }, poster }), OPTIONS);
    expect(outcome.status).toBe("posted");
    expect(outcome.event).toBe("COMMENT");
    expect(parseProvenance(poster.posts[0]!.body)?.head).toBe(HEAD);
    expect(poster.posts[0]!.body.split(`quoted: ${line}`).length - 1).toBe(2);
  });
});
