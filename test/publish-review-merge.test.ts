// Tests for tools/publish/review-merge.ts (#274), end to end against a scripted Runner: no gh,
// git, key command or reviewer runs. Every refusal asserts that no merge call was made, and the
// early ones that the reviewer never ran.

import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REPO } from "../tools/publish/cli";
import { parsePublishConfig } from "../tools/publish/config";
import { AfterWriteError, PublishRefusal } from "../tools/publish/errors";
import type { PipedResult, RunResult } from "../tools/publish/exec";
import { formatHubLine, type HubLine } from "../tools/pr-review/candidates";
import { PHASE_A_TIMEOUT_MS, PHASE_B_TIMEOUT_MS, REAL_IO, hubMain } from "../tools/pr-review/hub";
import { HIDDEN_FILES_NOTE } from "../tools/pr-review/tool-state";
import { SEVERITY_SET } from "../tools/pr-review/types";
import { remoteMatches, reviewerHubArgs, reviewMerge, type ReviewMergeArgs, type ReviewMergeContext } from "../tools/publish/review-merge";
import { BASE_HEAD, FakeRunner, HEAD, NOT_FOUND, on, REPO, TEST_MERGE, type Responder } from "./publish-fakes";

const CHECKOUT = process.platform === "win32" ? "C:/fixture/reviewer-checkout" : "/fixture/reviewer-checkout";
const WORK = process.platform === "win32" ? "C:/fixture/work" : "/fixture/work";
const TOOL_ROOT = process.platform === "win32" ? "C:/fixture/tool-checkout" : "/fixture/tool-checkout";
// The repository this tool and its reviewer come from. Distinct from REPO, the repository under
// review, so a test can tell the two origins apart.
const TOOL_REPO = "fixture-owner/fixture-tool";
const TOOL_HEAD = "f".repeat(40);
const TERMS = process.platform === "win32" ? "C:/fixture/terms.json" : "/fixture/terms.json";
const POLICY = process.platform === "win32" ? "C:/fixture/policy.json" : "/fixture/policy.json";
const STATE = process.platform === "win32" ? "C:/fixture/state" : "/fixture/state";
const REVIEWER_ENTRY = { keyCommand: ["fixture-key-cmd"], keyCommandEnv: { OP_BIOMETRIC_UNLOCK_ENABLED: "false" }, checkout: CHECKOUT, termsFile: TERMS };
const OWNERS = { "fixture-owner": { gitName: "fixture-owner", gitEmail: "fixture-owner@users.noreply.example.test", ghUser: "fixture-owner" } };
const CONFIG = parsePublishConfig(JSON.stringify({ owners: OWNERS, reviewers: { [REPO]: { ...REVIEWER_ENTRY, policyFile: POLICY, stateDir: STATE } } }));
const PREMERGE_CLI = join(CHECKOUT, "tools", "pr-review", "cli.ts");
const ARGS: ReviewMergeArgs = {
  repo: REPO,
  pr: 9,
  closes: [],
  allowAdmin: false,
  adminReasonFile: null,
  checksTimeoutMin: 30,
  toolHead: TOOL_HEAD,
};
const REASON_PATH = process.platform === "win32" ? "C:/fixture/reason.md" : "/fixture/reason.md";
const ADMIN_ARGS: ReviewMergeArgs = { ...ARGS, allowAdmin: true, adminReasonFile: REASON_PATH };
const REASON = "Administrator bypass: this change edits an owned path, which needs a code-owner review the operator cannot give.";
const MERGE_SHA = "d".repeat(40);

const GREEN = [{ __typename: "CheckRun", name: "bun test", status: "COMPLETED", conclusion: "SUCCESS" }];
const VIEW = {
  number: 9,
  state: "OPEN",
  isDraft: false,
  baseRefName: "main",
  headRefName: "feat/x",
  headRefOid: HEAD,
  isCrossRepository: false,
  mergeStateStatus: "CLEAN",
  title: "fix: wait for checks",
  body: "## Why\n\nBecause.\n",
  statusCheckRollup: GREEN,
};
// What the hub's pr command prints: one line, built by the hub's own formatter.
const COUNTS = Object.fromEntries([...SEVERITY_SET].map((severity) => [severity, 0]));
const hubLine = (overrides: Record<string, unknown> = {}): string =>
  `${formatHubLine({ repo: REPO, pr: 9, head: HEAD, status: "posted", code: null, event: "APPROVE", counts: COUNTS, reviewId: 1, ...overrides } as HubLine)}\n`;
const unpostedLine = (status: string, code: string, overrides: Record<string, unknown> = {}): string => hubLine({ status, code, event: null, counts: null, reviewId: null, ...overrides });
const APPROVE_OUTPUT = hubLine();
const COMMENT_OUTPUT = hubLine({ event: "COMMENT", counts: { ...COUNTS, naming: 1 } });
const PREMERGE_OK = `premerge #9  head=${HEAD}\n  checks: ok (1 total, 1 pass, 0 skipping, 0 other)\nPREMERGE OK  #9  head=${HEAD}\n`;
const isPremerge = (argv: readonly string[]) => argv[0] === "/fixture/bun" && argv[4] === "premerge";
const premergeSays = (result: Partial<RunResult>): Responder => (argv) => (isPremerge(argv) ? result : undefined);
const reviewerSays = (stdout: string, code = 0, producerCode = 0, stderr = ""): PipedResult => ({
  producerCode,
  producerSpawnError: false,
  consumer: { code, stdout, stderr, spawnError: false, timedOut: false },
});

// Answers successive `gh pr view --json=<PR fields>` calls with the given states, repeating the last.
function views(...states: object[]): Responder {
  let i = 0;
  return (argv) =>
    argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view" && String(argv[5]).startsWith("--json=number")
      ? { stdout: JSON.stringify(states[Math.min(i++, states.length - 1)]) }
      : undefined;
}

// Passes to the given responders only once premerge has run, so a test can change what the second
// decision reads and nothing the first one read.
function afterPremerge(...responders: Responder[]): Responder {
  let ran = false;
  return (argv, options) => {
    if (isPremerge(argv)) ran = true;
    if (!ran) return undefined;
    for (const responder of responders) {
      const hit = responder(argv, options);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
}

function gitSub(argv: readonly string[]): string[] {
  const at = argv.indexOf("-C");
  return argv[0] === "git" && at !== -1 ? argv.slice(at + 2) : [];
}

// What is read by default: CODEOWNERS at the base commit, changed files it does not own (tests of an
// owned path pass OWNED_FILES), the App's posted review (id 1, APPROVE_OUTPUT) as the latest review on
// the head, and base branch rules of which only the code-owner review is unmet.
const CODEOWNERS = "# owners\n/tools/ @fixture-owner\n";
const OWNED_FILES = ["README.md", "tools/x.ts"];
const codeownersAt = (path: string) => ["gh", "api", "-H", "Accept: application/vnd.github.raw", `repos/${REPO}/contents/${path}?ref=${BASE_HEAD}`];
const CODEOWNERS_AT_BASE = codeownersAt(".github/CODEOWNERS");
const REVIEWS = [
  { id: 5, state: "COMMENTED", canPush: false, author: "scanner", commit: HEAD },
  { id: 1, state: "APPROVED", canPush: true, author: "reviewer-app", commit: HEAD },
];
const RULES = [
  { type: "deletion", parameters: null },
  { type: "required_status_checks", parameters: { required_status_checks: [{ context: "bun test" }], strict_required_status_checks_policy: false } },
  {
    type: "pull_request",
    parameters: {
      allowed_merge_methods: ["merge", "rebase"],
      dismiss_stale_reviews_on_push: true,
      require_code_owner_review: true,
      require_last_push_approval: false,
      required_approving_review_count: 1,
      required_review_thread_resolution: false,
      required_reviewers: [],
    },
  },
];
const RULES_PATH = `repos/${REPO}/rules/branches/main?per_page=100`;
const PROTECTION = ["gh", "api", `repos/${REPO}/branches/main/protection`];
const UNPROTECTED: Partial<RunResult> = { code: 1, stderr: "gh: Branch not protected (HTTP 404)" };
const RUNS = [{ total: 1, name: "bun test", status: "completed", conclusion: "success", app: 15368 }];
const RUNS_PATH = `repos/${REPO}/commits/${HEAD}/check-runs?per_page=100`;
const jsonLines = (lines: unknown[]) => ({ stdout: lines.map((line) => JSON.stringify(line)).join("\n") + "\n" });
const paginated = (path: string, lines: unknown[]): Responder => on(["gh", "api", "--paginate", path], jsonLines(lines));
// The three reads that say what the merge changes: GitHub's test merge, its parents, and its
// comparison with the base head. A file is a path, or an entry as gh's --jq prints it.
const TEST_MERGE_READ = ["gh", "api", `repos/${REPO}/pulls/9`, "--jq", ".merge_commit_sha"];
const PARENTS_READ = ["gh", "api", `repos/${REPO}/git/commits/${TEST_MERGE}`];
const compareRead = (base: string) => ["gh", "api", `repos/${REPO}/compare/${base}...${TEST_MERGE}`];
const testMerge = (files: (string | object)[], base = BASE_HEAD): Responder[] => [
  on(TEST_MERGE_READ, { stdout: `${TEST_MERGE}\n` }),
  on(PARENTS_READ, { stdout: `${base}\n${HEAD}\n` }),
  on(compareRead(base), jsonLines(files.map((file) => (typeof file === "string" ? { path: file, status: "modified", previous: null } : file)))),
];

function scenario(
  opts: {
    views?: object[];
    commits?: string[];
    extra?: Responder[];
    merged?: string;
    closing?: unknown;
    files?: (string | object)[];
    reviews?: object[];
    rules?: object[];
    protection?: Partial<RunResult>;
    runs?: object[];
    codeowners?: Partial<RunResult>;
  } = {},
): FakeRunner {
  const commits = opts.commits ?? ["feat: x"];
  return new FakeRunner([
    ...(opts.extra ?? []),
    ...testMerge(opts.files ?? ["README.md", "src/x.ts"]),
    on(["gh", "api", "graphql", "--paginate"], { stdout: (opts.reviews ?? REVIEWS).map((line) => JSON.stringify(line)).join("\n") + "\n" }),
    paginated(RULES_PATH, opts.rules ?? RULES),
    on(PROTECTION, opts.protection ?? UNPROTECTED),
    paginated(RUNS_PATH, opts.runs ?? RUNS),
    on(CODEOWNERS_AT_BASE, opts.codeowners ?? { stdout: CODEOWNERS }),
    on(codeownersAt("CODEOWNERS"), NOT_FOUND),
    on(codeownersAt("docs/CODEOWNERS"), NOT_FOUND),
    on(["gh", "auth", "token", "-u", "fixture-owner"], { stdout: "fake-token\n" }),
    on(["gh", "api", `repos/${REPO}`, "--jq", ".default_branch"], { stdout: "main\n" }),
    on(["gh", "api", `repos/${REPO}/branches/main`], { stdout: `${BASE_HEAD}\n` }),
    on(["gh", "api", `repos/${REPO}/pulls/9`], { stdout: `${commits.length}\n` }),
    on(["gh", "api", "--paginate"], { stdout: commits.map((m) => JSON.stringify(m)).join("\n") + "\n" }),
    on(["gh", "pr", "checks"], { code: 0 }),
    views(...(opts.views ?? [VIEW])),
    premergeSays({ stdout: PREMERGE_OK }),
    on(["gh", "pr", "merge"], {}),
    on(["gh", "pr", "view", "9", `--repo=${REPO}`, "--json=state,mergeCommit,closingIssuesReferences"], {
      stdout: JSON.stringify({ state: opts.merged ?? "MERGED", mergeCommit: { oid: MERGE_SHA }, closingIssuesReferences: "closing" in opts ? opts.closing : [] }),
    }),
    on(["gh", "api", `repos/${TOOL_REPO}`, "--jq", ".default_branch"], { stdout: "main\n" }),
    on(["gh", "api", `repos/${TOOL_REPO}/branches/main`], { stdout: `${TOOL_HEAD}\n` }),
    // Both checkouts are clones of the tool's repository, never of the repository under review.
    (argv) => (gitSub(argv)[0] === "remote" ? { stdout: `https://github.com/${TOOL_REPO}.git\n` } : undefined),
  ]);
}

function ctx(runner: FakeRunner, overrides: Partial<ReviewMergeContext> = {}): ReviewMergeContext {
  return {
    runner,
    config: CONFIG,
    env: { PATH: "x", GH_TOKEN: "inherited" },
    workDir: WORK,
    toolRoot: TOOL_ROOT,
    toolRepo: TOOL_REPO,
    bunPath: "/fixture/bun",
    exists: () => true,
    toolState: () => ({ revision: TOOL_HEAD, dirty: false }),
    sleep: () => {},
    log: () => {},
    loadIdentity: () => ({
      ok: true,
      declared: true,
      accountEmail: true,
      decl: { names: ["Fixture Person"], emails: ["fixture@example.test"], username: "fixtureuser", hostname: "fixture-host" },
    }),
    readBody: () => REASON,
    ...overrides,
  };
}

function withReviewer(runner: FakeRunner, result: PipedResult): FakeRunner {
  runner.pipedResult = result;
  return runner;
}

// A refusal before the reviewer posts is a PublishRefusal (exit 2, nothing new published). Once a
// reviewer that exited 0 has posted its review, the same refusal is an AfterWriteError (exit 4) that
// names the review ahead of the cause.
async function refusal(run: Promise<unknown>, runner: FakeRunner, fragment: string, reviewerRan: boolean): Promise<void> {
  let error: unknown;
  try {
    await run;
  } catch (caught) {
    error = caught;
  }
  if (reviewerRan && runner.pipedResult.consumer.code === 0) {
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as Error).message).toStartWith("already written to GitHub: the App review on #9. Then stopped: ");
  } else {
    expect(error).toBeInstanceOf(PublishRefusal);
  }
  expect((error as Error).message).toContain(fragment);
  expect(runner.publishing()).toEqual([]);
  expect(runner.piped.length > 0).toBe(reviewerRan);
}

describe("review-merge: merges", () => {
  test("merges on APPROVE with the reviewed head pinned", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    expect(await reviewMerge(ctx(runner), ARGS)).toBe(`merged #9 at ${MERGE_SHA.slice(0, 7)} (App approval)`);
    expect(runner.publishing()).toEqual([
      ["gh", "pr", "merge", "9", `--repo=${REPO}`, "--merge", `--match-head-commit=${HEAD}`, "--subject=Merge pull request #9", "--body-file=-"],
    ]);
  });

  test("prints how many findings each severity has, and nothing else about them", async () => {
    const said: string[] = [];
    const counts = { ...COUNTS, naming: 1, "coverage-gap": 12 };
    await reviewMerge(ctx(withReviewer(scenario(), reviewerSays(hubLine({ counts }))), { log: (line) => said.push(line) }), ARGS);
    expect(said.filter((line) => line.startsWith("review: "))).toEqual([
      "review: status=posted event=APPROVE findings=13 correctness=0 security=0 fails-open=0 comment-accuracy=0 stale-citation=0 naming=1 coverage-gap=12 other=0",
    ]);
  });

  test("writes the merge commit message from the audited title and body, never GitHub's default", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    const merge = runner.calls.find((call) => call.argv[1] === "pr" && call.argv[2] === "merge")!;
    expect(merge.argv).toContain("--subject=Merge pull request #9");
    expect(merge.argv).toContain("--body-file=-");
    expect(merge.options.stdin).toBe(`${VIEW.title}\n\n${VIEW.body}`);
  });

  test("runs the reviewer from the work directory with the key piped, the head pinned and no inherited token", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    const { producer, consumer } = runner.piped[0]!;
    expect(producer.argv).toEqual(["fixture-key-cmd"]);
    expect(producer.cwd).toBe(WORK);
    expect(producer.env.OP_BIOMETRIC_UNLOCK_ENABLED).toBe("false");
    expect(producer.env.GH_TOKEN).toBeUndefined();
    expect(consumer.argv).toEqual([
      "/fixture/bun",
      "--cwd",
      WORK,
      join(CHECKOUT, "tools", "pr-review", "hub.ts"),
      "pr",
      "--config",
      POLICY,
      "--state",
      STATE,
      "--repo",
      REPO,
      "--pr",
      "9",
      "--expect-head",
      HEAD,
    ]);
    expect(consumer.cwd).toBe(WORK);
    for (const env of [producer.env, consumer.env]) expect(JSON.stringify(env)).not.toContain("fake-token");
    expect(consumer.env.GH_TOKEN).toBeUndefined();
  });

  // A command line the hub does not take is a usage error, exit 1. This one gets as far as the config,
  // which does not exist.
  test("runs the hub with a command line the hub takes", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    const cwd = mkdtempSync(join(tmpdir(), "publish-review-merge-"));
    const said: string[] = [];
    const error = spyOn(console, "error").mockImplementation((...args) => void said.push(args.join(" ")));
    try {
      expect(await hubMain(runner.piped[0]!.consumer.argv.slice(4), { ...REAL_IO, cwd: () => cwd })).toBe(2);
    } finally {
      error.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
    expect(said.join("\n")).toStartWith("refused: the hub config is invalid");
  });

  // Cut short, the hub leaves its lock and perhaps a phase that still posts, so it has to end first. Its
  // own checks and requests come on top of the phases, so a limit barely above them would still cut it short.
  test("gives the hub minutes more than both of its phases may take together", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    expect(runner.piped[0]!.consumer.timeoutMs).toBeGreaterThanOrEqual(PHASE_A_TIMEOUT_MS + PHASE_B_TIMEOUT_MS + 5 * 60_000);
  });

  test("names the configured identity and token helper on every git call", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    const gitCalls = runner.calls.filter((call) => call.argv[0] === "git");
    expect(gitCalls.length).toBe(2);
    for (const call of gitCalls) {
      expect(call.argv).toContain("user.name=fixture-owner");
      expect(call.argv).toContain("credential.helper=");
      expect(call.argv.some((a) => a.startsWith("credential.https://github.com.helper=!"))).toBe(true);
      expect(call.argv.some((a) => a.startsWith("credential.helper=!"))).toBe(false);
      expect(call.options.env?.PUBLISH_GIT_TOKEN).toBe("fake-token");
      expect(call.options.env?.GH_TOKEN).toBeUndefined();
    }
  });

  // Pull requests 370 and 372 touched an owned path and GitHub reported them CLEAN (#373), so an owned
  // path is held to the bypass checks on that merge state too.
  test("takes the bypass for an owned path GitHub reports CLEAN with --allow-admin, posting the reason first", async () => {
    const runner = withReviewer(scenario({ files: OWNED_FILES, extra: [on(["gh", "pr", "comment"], {})] }), reviewerSays(APPROVE_OUTPUT));
    expect(await reviewMerge(ctx(runner), ADMIN_ARGS)).toContain("administrator bypass");
    const published = runner.publishing();
    expect(published.map((argv) => argv[2])).toEqual(["comment", "merge"]);
    expect(published[1]).toContain("--admin");
  });

  test("merges an unowned change on CLEAN with --allow-admin when every bypass-only read fails, posting no reason", async () => {
    const failed = { code: 1, stderr: "gh: Server Error (HTTP 500)" };
    const runner = withReviewer(
      scenario({
        protection: failed,
        extra: [
          on(["gh", "api", "graphql", "--paginate"], failed),
          on(["gh", "api", "--paginate", RULES_PATH], failed),
          on(["gh", "api", "--paginate", RUNS_PATH], failed),
        ],
      }),
      reviewerSays(APPROVE_OUTPUT),
    );
    expect(await reviewMerge(ctx(runner), ADMIN_ARGS)).toContain("App approval");
    expect(runner.publishing().map((argv) => argv[2])).toEqual(["merge"]);
  });

  // GitHub uses the first CODEOWNERS it finds in .github/, then the root, then docs/. Each run reads
  // them twice, once for each decision.
  const twice = (reads: string[]) => [...reads, ...reads];
  const codeownersReads = (runner: FakeRunner) => runner.calls.map((call) => call.argv.join(" ")).filter((line) => line.includes("CODEOWNERS"));

  test("uses the first CODEOWNERS found and reads no later one", async () => {
    const free = "/other/ @fixture-owner\n";
    const inGithub = withReviewer(scenario({ files: OWNED_FILES, codeowners: { stdout: free }, extra: [on(codeownersAt("CODEOWNERS"), { stdout: CODEOWNERS })] }), reviewerSays(APPROVE_OUTPUT));
    expect(await reviewMerge(ctx(inGithub), ARGS)).toContain("App approval");
    expect(codeownersReads(inGithub)).toEqual(twice([CODEOWNERS_AT_BASE.join(" ")]));
    const inRoot = withReviewer(
      scenario({ files: OWNED_FILES, codeowners: NOT_FOUND, extra: [on(codeownersAt("CODEOWNERS"), { stdout: free }), on(codeownersAt("docs/CODEOWNERS"), { stdout: CODEOWNERS })] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    expect(await reviewMerge(ctx(inRoot), ARGS)).toContain("App approval");
    expect(codeownersReads(inRoot)).toEqual(twice([CODEOWNERS_AT_BASE.join(" "), codeownersAt("CODEOWNERS").join(" ")]));
  });

  test("merges on CLEAN when none of the three CODEOWNERS locations has one, since nothing is owned", async () => {
    const runner = withReviewer(scenario({ files: OWNED_FILES, codeowners: NOT_FOUND }), reviewerSays(APPROVE_OUTPUT));
    expect(await reviewMerge(ctx(runner), ARGS)).toContain("App approval");
    expect(codeownersReads(runner)).toEqual(twice([".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].map((path) => codeownersAt(path).join(" "))));
  });

  test("uses the administrator bypass for an APPROVE on a blocked merge with --allow-admin, posting the reason first", async () => {
    const runner = withReviewer(
      scenario({ files: OWNED_FILES, views: [VIEW, VIEW, { ...VIEW, mergeStateStatus: "BLOCKED" }], extra: [on(["gh", "pr", "comment"], {})] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    expect(await reviewMerge(ctx(runner), ADMIN_ARGS)).toContain("administrator bypass");
    const published = runner.publishing();
    expect(published.map((argv) => argv[2])).toEqual(["comment", "merge"]);
    expect(published[1]).toContain("--admin");
    expect(runner.calls.find((call) => call.argv[2] === "comment")!.options.stdin).toBe(REASON);
  });

  test("reads CODEOWNERS for the bypass at the base commit, never at the pull request's head", async () => {
    const runner = withReviewer(
      scenario({ files: OWNED_FILES, views: [VIEW, VIEW, { ...VIEW, mergeStateStatus: "BLOCKED" }], extra: [on(["gh", "pr", "comment"], {})] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    await reviewMerge(ctx(runner), ADMIN_ARGS);
    expect(codeownersReads(runner)).toEqual(twice([CODEOWNERS_AT_BASE.join(" ")]));
  });

  test("reads only CODEOWNERS and what the test merge changes for ownership without --allow-admin, once per decision, and nothing for the bypass", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    const lines = runner.calls.map((call) => call.argv.join(" "));
    const reads = lines.filter((line) => /CODEOWNERS|\/files|graphql|rules\/branches|merge_commit_sha|git\/commits|compare|protection|check-runs/.test(line));
    expect(reads.map((line) => line.split(" --jq ")[0]!)).toEqual(
      twice([CODEOWNERS_AT_BASE.join(" "), `gh api repos/${REPO}/pulls/9`, PARENTS_READ.join(" "), compareRead(BASE_HEAD).join(" ")]),
    );
  });

  test("runs premerge on the reviewed head, under the configured account, before it merges", async () => {
    const linked = [12, 3].map((number) => ({ number, repository: { name: "fixture-repo", owner: { login: "fixture-owner" } } }));
    const runner = withReviewer(scenario({ views: [{ ...VIEW, body: `${VIEW.body}\nCloses #12\nCloses #3\n` }], closing: linked }), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), { ...ARGS, closes: [12, 3] });
    const at = runner.calls.findIndex((call) => isPremerge(call.argv));
    expect(at).toBeGreaterThan(-1);
    const premerge = runner.calls[at]!;
    expect(premerge.argv).toEqual([
      "/fixture/bun",
      "--cwd",
      WORK,
      PREMERGE_CLI,
      "premerge",
      "--pr",
      "9",
      "--repo",
      REPO,
      "--closes",
      "3,12",
      "--terms",
      TERMS,
      "--identity",
      "fixture-owner <fixture-owner@users.noreply.example.test>",
      "--expect-head",
      HEAD,
    ]);
    expect(premerge.options.cwd).toBe(WORK);
    expect(premerge.options.env?.GH_TOKEN).toBe("fake-token");
    expect(at).toBeLessThan(runner.calls.findIndex((call) => call.argv[2] === "merge"));
  });

  test("passes --closes none to premerge when nothing is declared", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    const argv = runner.calls.find((call) => isPremerge(call.argv))!.argv;
    expect(argv[argv.indexOf("--closes") + 1]).toBe("none");
  });

  test("runs premerge before it posts an administrator-bypass reason", async () => {
    const runner = withReviewer(
      scenario({ files: OWNED_FILES, views: [VIEW, VIEW, { ...VIEW, mergeStateStatus: "BLOCKED" }], extra: [on(["gh", "pr", "comment"], {})] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    await reviewMerge(ctx(runner), ADMIN_ARGS);
    const premerge = runner.calls.findIndex((call) => isPremerge(call.argv));
    expect(premerge).toBeGreaterThan(-1);
    expect(premerge).toBeLessThan(runner.calls.findIndex((call) => call.argv[2] === "comment"));
  });

  test("posts no reason when --allow-admin was given but a plain merge sufficed", async () => {
    const runner = withReviewer(scenario({ extra: [on(["gh", "pr", "comment"], {})] }), reviewerSays(APPROVE_OUTPUT));
    expect(await reviewMerge(ctx(runner), ADMIN_ARGS)).toContain("App approval");
    expect(runner.publishing().map((argv) => argv[2])).toEqual(["merge"]);
  });

  test("waits out an UNKNOWN merge state", async () => {
    let slept = 0;
    const runner = withReviewer(scenario({ views: [VIEW, VIEW, { ...VIEW, mergeStateStatus: "UNKNOWN" }, VIEW] }), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner, { sleep: () => slept++ }), ARGS);
    expect(slept).toBe(1);
  });
});

describe("review-merge: refuses before the reviewer runs", () => {
  // The hub runs only with --config and --state, so a reviewer entry must name both, or every run
  // would end in a usage error after the checks wait.
  test.each([
    ["policyFile", { stateDir: STATE }],
    ["stateDir", { policyFile: POLICY }],
  ])("a reviewer entry that names no %s", async (missing, rest) => {
    const runner = scenario();
    const config = parsePublishConfig(JSON.stringify({ owners: OWNERS, reviewers: { [REPO]: { ...REVIEWER_ENTRY, ...rest } } }));
    await refusal(reviewMerge(ctx(runner, { config }), ARGS), runner, missing, false);
    expect(runner.calls.some((call) => call.argv[1] === "pr")).toBe(false);
  });

  // The merge commit carries the title and body onto the default branch, where only a
  // history rewrite removes them, so they pass the same identity scan a body does when published.
  for (const [name, view] of [
    ["a declared name in the body", { ...VIEW, body: `${VIEW.body}
Thanks, Fixture Person.
` }],
    ["a session link in the title", { ...VIEW, title: "fix: see https://claude.ai/code/session_0123456789abcdef" }],
  ] as const) {
    test(`a merge whose title and body carry ${name}`, async () => {
      const runner = withReviewer(scenario({ views: [view] }), reviewerSays(APPROVE_OUTPUT));
      await refusal(reviewMerge(ctx(runner), ARGS), runner, "refusing to publish", false);
    });
  }
  // The checkout this tool runs from holds the token and the merge rule, so it meets the reviewer
  // checkout's bar: clean, and at its origin's default branch head.
  test("this tool's own checkout carrying uncommitted changes", async () => {
    const runner = scenario();
    await refusal(
      reviewMerge(ctx(runner, { toolState: (root) => ({ revision: TOOL_HEAD, dirty: root === TOOL_ROOT }) }), ARGS),
      runner,
      `own checkout has uncommitted changes. ${HIDDEN_FILES_NOTE}`,
      false,
    );
    expect(runner.calls.some((call) => call.argv[1] === "pr")).toBe(false);
  });

  // A fork's default branch head is not reviewed code, so the checkout has to be a clone of the
  // repository this tool's merge rule comes from, not just any GitHub repository.
  test("this tool's own checkout cloned from another repository", async () => {
    // The fork's own default branch head is the checkout's revision, so only the origin differs.
    const runner = scenario({
      extra: [
        (argv) => (gitSub(argv)[0] === "remote" && argv.includes(TOOL_ROOT) ? { stdout: `https://github.com/${TOOL_REPO}-fork.git\n` } : undefined),
        on(["gh", "api", `repos/${TOOL_REPO}-fork`, "--jq", ".default_branch"], { stdout: "main\n" }),
        on(["gh", "api", `repos/${TOOL_REPO}-fork/branches/main`], { stdout: `${TOOL_HEAD}\n` }),
      ],
    });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "own checkout's origin is not", false);
    expect(runner.calls.some((call) => call.argv[1] === "pr")).toBe(false);
  });

  test("this tool's own checkout away from --tool-head", async () => {
    const runner = scenario();
    await refusal(
      reviewMerge(ctx(runner, { toolState: (root) => ({ revision: root === TOOL_ROOT ? "e".repeat(40) : TOOL_HEAD, dirty: false }) }), ARGS),
      runner,
      "own checkout is not at --tool-head",
      false,
    );
    expect(runner.calls.some((call) => call.argv[1] === "pr")).toBe(false);
  });

  // Both checkouts at the pin, but the pin is not the tool repository's default branch head, so the
  // code the run would trust is not reviewed code.
  test("a --tool-head away from the default branch head", async () => {
    const runner = scenario();
    const stale = "e".repeat(40);
    await refusal(
      reviewMerge(ctx(runner, { toolState: () => ({ revision: stale, dirty: false }) }), { ...ARGS, toolHead: stale }),
      runner,
      "not at its default branch's current head",
      false,
    );
    expect(runner.calls.some((call) => call.argv[1] === "pr")).toBe(false);
  });

  test("no reviewer in the config", async () => {
    const runner = scenario();
    const config = parsePublishConfig(JSON.stringify({ owners: { "fixture-owner": CONFIG.owners["fixture-owner"] } }));
    await refusal(reviewMerge(ctx(runner, { config }), ARGS), runner, "no reviewer", false);
  });

  test("an admin reason carrying an identifying string", async () => {
    const runner = scenario();
    await refusal(reviewMerge(ctx(runner, { readBody: () => "Bypass approved by Fixture Person." }), ADMIN_ARGS), runner, "admin reason: declared name #1", false);
  });

  test("an admin reason carrying a closing keyword", async () => {
    const runner = scenario();
    await refusal(reviewMerge(ctx(runner, { readBody: () => "Bypass; fixes #3." }), ADMIN_ARGS), runner, "closing keyword", false);
  });

  test("--allow-admin with no reason file", async () => {
    const runner = scenario();
    await refusal(reviewMerge(ctx(runner), { ...ADMIN_ARGS, adminReasonFile: null }), runner, "needs --admin-reason-file", false);
  });

  test("a reviewer checkout without the reviewer", async () => {
    const runner = scenario();
    await refusal(reviewMerge(ctx(runner, { exists: () => false }), ARGS), runner, "holds no tools/pr-review/", false);
    for (const missing of ["hub.ts", "cli.ts"]) {
      await refusal(reviewMerge(ctx(runner, { exists: (path) => !path.endsWith(missing) }), ARGS), runner, `holds no tools/pr-review/${missing}`, false);
    }
  });

  test("a draft", async () => {
    const runner = scenario({ views: [{ ...VIEW, isDraft: true }] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "draft", false);
  });

  test("a pull request into another base", async () => {
    const runner = scenario({ views: [{ ...VIEW, baseRefName: "release" }] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "default branch", false);
  });

  // Review Focus 5: the merge commit carries the title onto the default branch.
  test("an undeclared closing keyword in the title", async () => {
    const runner = scenario({ views: [{ ...VIEW, title: "Fixes #12: wait for checks" }] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "undeclared: 1", false);
  });

  test("an undeclared closing keyword in a commit message", async () => {
    const runner = scenario({ commits: ["feat: x\n\ncloses #4"] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "undeclared: 1", false);
  });

  test("checks that outlast the timeout", async () => {
    const runner = scenario({ extra: [on(["gh", "pr", "checks"], { timedOut: true, code: null })] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "did not finish within 30 minutes", false);
  });

  test("a head that moved while checks ran", async () => {
    const runner = scenario({ views: [VIEW, { ...VIEW, headRefOid: "c".repeat(40) }] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "head moved", false);
  });

  test("a failed check", async () => {
    const red = { ...VIEW, statusCheckRollup: [{ __typename: "CheckRun", name: "Pester", status: "COMPLETED", conclusion: "FAILURE" }] };
    const runner = scenario({ views: [VIEW, red] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "1 not successful", false);
  });

  // Review Focus 4: run straight after a push, before CI has registered any check.
  test("no checks registered yet", async () => {
    const runner = scenario({ views: [VIEW, { ...VIEW, statusCheckRollup: [] }] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "0 total", false);
  });

  // The reviewer receives the App key and premerge the owner's token, so their code must be this
  // tool's own reviewed code. A clone of the repository under review would run whatever anyone who
  // can write to that repository's default branch put there.
  test("a reviewer checkout cloned from the repository under review", async () => {
    const runner = scenario({
      extra: [(argv) => (gitSub(argv)[0] === "remote" && argv.includes(CHECKOUT) ? { stdout: `https://github.com/${REPO}.git\n` } : undefined)],
    });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "reviewer checkout's origin is not the repository this tool comes from", false);
  });

  test("a reviewer checkout whose origin is another repository", async () => {
    const runner = scenario({
      extra: [(argv) => (gitSub(argv)[0] === "remote" && argv.includes(CHECKOUT) ? { stdout: "https://github.com/someone/else.git\n" } : undefined)],
    });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "reviewer checkout's origin is not the repository this tool comes from", false);
  });

  test("a reviewer checkout away from --tool-head", async () => {
    const runner = scenario();
    await refusal(
      reviewMerge(ctx(runner, { toolState: (root) => ({ revision: root === CHECKOUT ? "e".repeat(40) : TOOL_HEAD, dirty: false }) }), ARGS),
      runner,
      "reviewer checkout is not a clean copy of --tool-head",
      false,
    );
  });

  test("a dirty reviewer checkout", async () => {
    const runner = scenario();
    await refusal(
      reviewMerge(ctx(runner, { toolState: (root) => ({ revision: TOOL_HEAD, dirty: root === CHECKOUT }) }), ARGS),
      runner,
      `reviewer checkout is not a clean copy of --tool-head. ${HIDDEN_FILES_NOTE}`,
      false,
    );
  });

  // git exports GIT_DIR inside every hook. Inherited, it would make the origin checks read whatever
  // repository it names rather than the checkout -C names.
  test("runs every git and child process without the inherited repository-redirecting variables", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    const env = { PATH: "x", GH_TOKEN: "inherited", GIT_DIR: "/elsewhere/.git", git_work_tree: "/elsewhere", GIT_CONFIG_KEY_0: "core.worktree" };
    await reviewMerge(ctx(runner, { env }), ARGS);
    const gitCalls = runner.calls.filter((call) => call.argv[0] === "git");
    expect(gitCalls.length).toBeGreaterThan(0);
    for (const call of runner.calls) {
      for (const name of ["GIT_DIR", "git_work_tree", "GIT_CONFIG_KEY_0"]) expect(call.options.env?.[name]).toBeUndefined();
    }
    for (const call of gitCalls) expect(call.argv).toContain("-C");
    expect(runner.piped.length).toBe(1);
    for (const spec of runner.piped.flatMap((pipe) => [pipe.producer, pipe.consumer])) {
      for (const name of ["GIT_DIR", "git_work_tree", "GIT_CONFIG_KEY_0"]) expect(spec.env[name]).toBeUndefined();
    }
  });

  test("never fetches, switches or otherwise moves the reviewer checkout", async () => {
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    await reviewMerge(ctx(runner), ARGS);
    const moves = runner.calls.filter((call) => ["fetch", "checkout", "switch", "reset", "pull"].includes(gitSub(call.argv)[0] ?? ""));
    expect(moves).toEqual([]);
  });

  test("git missing from PATH", async () => {
    const runner = scenario({ extra: [(argv) => (argv[0] === "git" ? { spawnError: true, code: null } : undefined)] });
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "git is not on PATH", false);
  });
});

describe("review-merge: refuses after the reviewer runs", () => {
  // The title and body can change while the reviewer runs. The last read before the merge is the
  // text the merge commit carries, so the scan repeats on it.
  test("a merge whose title and body gained an identifying string after the first read", async () => {
    const dirty = { ...VIEW, body: `${VIEW.body}
Thanks, Fixture Person.
` };
    const runner = withReviewer(scenario({ views: [VIEW, VIEW, dirty] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "refusing to publish", true);
    expect(runner.calls.some((call) => isPremerge(call.argv))).toBe(true);
  });

  // Nothing can have been posted in any of these, so each is a plain refusal (exit 2).
  async function nothingPosted(result: PipedResult, ...fragments: string[]): Promise<string> {
    const runner = withReviewer(scenario(), result);
    const error = await reviewMerge(ctx(runner), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PublishRefusal);
    for (const fragment of fragments) expect((error as Error).message).toContain(fragment);
    expect(runner.publishing()).toEqual([]);
    return (error as Error).message;
  }

  test("a key command that failed", async () => {
    await nothingPosted(reviewerSays("", 2, 1, "refused: the frames end early\n"), "key command failed", "the frames end early");
  });

  test("a hub or a key command that could not be started", async () => {
    const ok = reviewerSays("");
    await nothingPosted({ ...ok, producerSpawnError: true }, "key command could not be started");
    await nothingPosted({ ...ok, consumer: { ...ok.consumer, code: null, spawnError: true } }, "could not start");
  });

  test.each([
    [2, "refused", "identity-hit"],
    [2, "refused", "not-installed"],
    [0, "skipped", "ci-pending-or-unbound"],
    [0, "skipped", "daily-cap"],
    // The store could not be closed after the line.
    [2, "skipped", "draft"],
  ])("a hub that exits %d with a %s line is a refusal that names the code %s", async (code, status, reason) => {
    await nothingPosted(reviewerSays(unpostedLine(status, reason), code), `(${reason})`, "Nothing was posted or merged");
  });

  test.each([
    ["the pull request could not be read, so the line has no head", 0, unpostedLine("skipped", "unreadable", { head: null }), "unreadable"],
    ["the head moved before the hub looked, so the line has the new one", 2, unpostedLine("refused", "expect-head", { head: "c".repeat(40) }), "expect-head"],
  ])("%s", async (_name, code, line, reason) => {
    await nothingPosted(reviewerSays(line, code), `(${reason})`);
  });

  test("a head the App already reviewed says how to go on", async () => {
    for (const [code, status] of [[0, "skipped"], [2, "refused"]] as const) {
      await nothingPosted(reviewerSays(unpostedLine(status, "already-reviewed"), code), "already-reviewed", "Push a new commit, or have the operator merge it by hand");
    }
  });

  test("a hub that exits 2 with no line passes on its own reason, and nothing else it wrote to stderr", async () => {
    const esc = String.fromCharCode(27);
    const message = await nothingPosted(
      reviewerSays("", 2, 0, `warning: zebra\nrefused: the hub's checkout is not at the commit harness.pin names${esc}\n`),
      "the hub's checkout is not at the commit harness.pin names. Nothing was posted or merged",
    );
    expect(message).not.toContain("zebra");
    expect(message).not.toContain(esc);
    await nothingPosted(reviewerSays("", 2), "Nothing was posted or merged");
  });

  test("a COMMENT without --allow-admin", async () => {
    const runner = withReviewer(scenario(), reviewerSays(COMMENT_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "operator override", true);
  });

  // A COMMENT never merges through this tool, with --allow-admin and on an owned path included:
  // merging one is an operator override, done by hand with a rationale comment.
  test("a COMMENT, even with --allow-admin on a blocked merge", async () => {
    const runner = withReviewer(
      scenario({ files: OWNED_FILES, views: [VIEW, VIEW, { ...VIEW, mergeStateStatus: "BLOCKED" }], extra: [on(["gh", "pr", "comment"], {})] }),
      reviewerSays(COMMENT_OUTPUT),
    );
    await refusal(reviewMerge(ctx(runner), ADMIN_ARGS), runner, "bypass-rationale comment", true);
    expect(runner.calls.some((call) => isPremerge(call.argv))).toBe(false);
  });

  test.each([
    ["REQUEST_CHANGES", { event: "REQUEST_CHANGES", counts: { ...COUNTS, security: 1 } }],
    ["an APPROVE that counts a finding at the floor", { counts: { ...COUNTS, "fails-open": 1 } }],
  ])("%s", async (_name, overrides) => {
    const runner = withReviewer(scenario(), reviewerSays(hubLine(overrides)));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "1 finding(s) at or above the floor", true);
  });

  // With --allow-admin, a BLOCKED merge state, or an owned path on a CLEAN one, gets the bypass only
  // when nothing but the code-owner review can be unmet. Each case leaves the merge to the operator,
  // and posts no bypass reason. The first list owns nothing, so on CLEAN it merges plainly.
  const BLOCKED = [VIEW, VIEW, { ...VIEW, mergeStateStatus: "BLOCKED" }];
  type BypassCase = [string, Parameters<typeof scenario>[0], string];
  const nothingOwned: BypassCase[] = [
    ["no changed file is code-owned", { files: ["README.md", "docs/x.md"] }, "no changed file is code-owned"],
    ["the base commit has no CODEOWNERS", { codeowners: { code: 1, stderr: "gh: Not Found (HTTP 404)" } }, "no CODEOWNERS"],
  ];
  const bypassCases: BypassCase[] = [
    ["the list of what the merge changes is at GitHub's cap", { files: Array(300).fill("tools/x.ts") }, "could not be read whole"],
    ["the only owned path is the old name of a rename", { files: [{ path: "docs/x.ts", status: "renamed", previous: "tools/x.ts" }] }, "no changed file is code-owned"],
    ["CODEOWNERS could not be read", { codeowners: { code: 1, stderr: "gh: Server Error (HTTP 500)" } }, "could not be established"],
    ["a CODEOWNERS line this tool does not accept", { codeowners: { stdout: "/tools/ @fixture-owner\n*.md @fixture-owner\n" } }, "(line 2)"],
    ["another review after the App's", { reviews: [...REVIEWS, { id: 6, state: "COMMENTED", canPush: true, author: "someone", commit: HEAD }] }, "latest review"],
    [
      "another reviewer's earlier request for changes still stands",
      { reviews: [{ id: 4, state: "CHANGES_REQUESTED", canPush: true, author: "someone", commit: HEAD }, ...REVIEWS] },
      "requests changes",
    ],
    ["reviews that are not the expected shape", { reviews: [{ id: "1", state: "APPROVED", canPush: true, author: "reviewer-app", commit: HEAD }] }, "could not be established"],
    ["the base branch has a rule the tool cannot check", { rules: [...RULES, { type: "code_quality", parameters: { severity: "errors" } }] }, "code_quality rule"],
    ["the App's approval does not count", { reviews: [REVIEWS[0], { ...REVIEWS[1], canPush: false }] }, "counted approvals"],
    ["classic protection could not be read", { protection: { code: 1, stderr: "gh: Server Error (HTTP 500)" } }, "could not be established"],
    ["classic protection answers 404 for another reason", { protection: { code: 1, stderr: "gh: Not Found (HTTP 404)" } }, "could not be established"],
    ["classic protection requires linear history", { protection: { stdout: JSON.stringify({ required_linear_history: { enabled: true } }) } }, "classic branch protection"],
    [
      "a required check names an app the head's run did not come from",
      { rules: RULES.map((rule) => (rule.type === "required_status_checks" ? { ...rule, parameters: { required_status_checks: [{ context: "bun test", integration_id: 1 }], strict_required_status_checks_policy: false } } : rule)) },
      "from the app the rule names",
    ],
    ["the head's check runs could not be read whole", { runs: [{ ...RUNS[0], total: 2 }] }, "could not be established"],
    ["the branch rules could not be read", { extra: [on(["gh", "api", "--paginate", RULES_PATH], { code: 1, stderr: "HTTP 500" })] }, "could not be established"],
  ];
  for (const [state, views, cases] of [
    ["BLOCKED", BLOCKED, [...nothingOwned, ...bypassCases]],
    ["CLEAN", [VIEW], bypassCases],
  ] as const) {
    for (const [name, opts, fragment] of cases) {
      test(`an administrator bypass on ${state} when ${name}`, async () => {
        const runner = withReviewer(scenario({ files: OWNED_FILES, ...opts, views: [...views], extra: [...(opts?.extra ?? []), on(["gh", "pr", "comment"], {})] }), reviewerSays(APPROVE_OUTPUT));
        await refusal(reviewMerge(ctx(runner), ADMIN_ARGS), runner, fragment, true);
      });
    }
  }

  test("an administrator bypass when the base branch's review rule does not allow a merge commit", async () => {
    const rules = RULES.map((rule) => (rule.type === "pull_request" ? { ...rule, parameters: { ...rule.parameters, allowed_merge_methods: ["squash", "rebase"] } } : rule));
    const runner = withReviewer(scenario({ files: OWNED_FILES, rules, views: BLOCKED, extra: [on(["gh", "pr", "comment"], {})] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ADMIN_ARGS), runner, "pull_request rule", true);
  });

  // #373: GitHub reported CLEAN for pull requests on an owned path, so the tool checks ownership
  // itself on every run and never merges one without the operator's order.
  test("a CLEAN merge that touches an owned path, without --allow-admin", async () => {
    const runner = withReviewer(scenario({ files: OWNED_FILES }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "--allow-admin is only for a merge the operator ordered", true);
    expect(runner.calls.some((call) => isPremerge(call.argv))).toBe(false);
  });

  // The pull request's own file list is a diff from a merge base, which can leave out an owned file
  // the merge changes. What GitHub's test merge changes against the base head decides.
  test("a CLEAN merge that changes an owned path the pull request's own file list leaves out", async () => {
    const own = [
      on(["gh", "api", `repos/${REPO}/pulls/9`, "--jq", ".changed_files"], { stdout: "1\n" }),
      paginated(`repos/${REPO}/pulls/9/files?per_page=100`, [{ path: "docs/x", status: "modified", previous: null }]),
    ];
    const runner = withReviewer(scenario({ files: ["tools/x.ts"], extra: own }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "owned path", true);
  });

  test("a CLEAN merge that renames an owned file to a path nothing owns", async () => {
    const files = [{ path: "docs/x.ts", status: "renamed", previous: "tools/x.ts" }];
    const runner = withReviewer(scenario({ files }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "owned path", true);
  });

  for (const path of ["CODEOWNERS", "docs/CODEOWNERS"]) {
    test(`a CLEAN merge that touches a path owned under ${path}, when no earlier location has a CODEOWNERS`, async () => {
      const runner = withReviewer(scenario({ files: OWNED_FILES, codeowners: NOT_FOUND, extra: [on(codeownersAt(path), { stdout: CODEOWNERS })] }), reviewerSays(APPROVE_OUTPUT));
      await refusal(reviewMerge(ctx(runner), ARGS), runner, "owned path", true);
    });
  }

  const SERVER_ERROR = { code: 1, stderr: "gh: Server Error (HTTP 500)" };
  const unreadable: [string, Parameters<typeof scenario>[0], string][] = [
    ["CODEOWNERS could not be read", { codeowners: SERVER_ERROR }, "reading CODEOWNERS"],
    ["GitHub could not find the base commit", { codeowners: { code: 1, stderr: `gh: No commit found for the ref ${BASE_HEAD} (HTTP 404)` } }, "reading CODEOWNERS"],
    ["a later CODEOWNERS location could not be read", { codeowners: NOT_FOUND, extra: [on(codeownersAt("CODEOWNERS"), SERVER_ERROR)] }, "reading CODEOWNERS"],
    ["a CODEOWNERS line is not one this tool accepts", { codeowners: { stdout: "/tools/ @fixture-owner\n*.md @fixture-owner\n" } }, "(line 2)"],
    ["the list of what the merge changes is at GitHub's cap", { files: Array(300).fill("README.md") }, "could not be read whole"],
    ["the list of what the merge changes is empty", { files: [] }, "could not be read whole"],
    ["that list could not be read", { extra: [on(compareRead(BASE_HEAD), SERVER_ERROR)] }, "reading what the merge changes"],
    ["GitHub has no test merge", { extra: [on(TEST_MERGE_READ, { stdout: "\n" })] }, "gives no test merge"],
    ["the test merge is on an older base head", { extra: [on(PARENTS_READ, { stdout: `${"e".repeat(40)}\n${HEAD}\n` })] }, "test merge is not"],
    ["the default branch head could not be read", { extra: [on(["gh", "api", `repos/${REPO}/branches/main`], NOT_FOUND)] }, "default branch could not be read"],
  ];
  for (const [name, opts, fragment] of unreadable) {
    for (const args of [ARGS, ADMIN_ARGS]) {
      test(`a CLEAN merge when ${name}, ${args.allowAdmin ? "with" : "without"} --allow-admin`, async () => {
        const runner = withReviewer(scenario({ ...opts, extra: [...(opts?.extra ?? []), on(["gh", "pr", "comment"], {})] }), reviewerSays(APPROVE_OUTPUT));
        await refusal(reviewMerge(ctx(runner), args), runner, fragment, true);
      });
    }
  }

  test("premerge blocked", async () => {
    const runner = withReviewer(
      scenario({ extra: [premergeSays({ code: 2, stdout: `  commit identity: FAIL (1 commit(s))\nPREMERGE BLOCKED  #9\n` })] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "premerge", true);
  });

  test("premerge blocked before an administrator-bypass reason is posted", async () => {
    const runner = withReviewer(
      scenario({
        files: OWNED_FILES,
        views: [VIEW, VIEW, { ...VIEW, mergeStateStatus: "BLOCKED" }],
        extra: [premergeSays({ code: 2, stdout: `PREMERGE BLOCKED  #9\n` }), on(["gh", "pr", "comment"], {})],
      }),
      reviewerSays(APPROVE_OUTPUT),
    );
    await refusal(reviewMerge(ctx(runner), ADMIN_ARGS), runner, "premerge", true);
  });

  test("premerge exiting 0 without its OK line", async () => {
    const runner = withReviewer(scenario({ extra: [premergeSays({ code: 0, stdout: "" })] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "premerge", true);
  });

  test("premerge passing on another head", async () => {
    const other = "c".repeat(40);
    const runner = withReviewer(scenario({ extra: [premergeSays({ code: 0, stdout: `PREMERGE OK  #9  head=${other}\n` })] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "premerge", true);
  });

  test("premerge passing for another pull request", async () => {
    const runner = withReviewer(scenario({ extra: [premergeSays({ code: 0, stdout: `PREMERGE OK  #19  head=${HEAD}\n` })] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "premerge", true);
  });

  test("premerge exiting non-zero, even beside an OK line", async () => {
    const runner = withReviewer(scenario({ extra: [premergeSays({ code: 1, stdout: `PREMERGE OK  #9  head=${HEAD}\n` })] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "premerge did not pass", true);
  });

  test("premerge that could not start", async () => {
    const runner = withReviewer(scenario({ extra: [premergeSays({ spawnError: true, code: null })] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "could not start premerge", true);
  });

  // Killed at its timeout, whatever it printed and whatever code the runner reports.
  test("premerge that timed out", async () => {
    const runner = withReviewer(
      scenario({ extra: [premergeSays({ timedOut: true, code: 0, stdout: `PREMERGE OK  #9  head=${HEAD}\n` })] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "did not finish in time", true);
  });

  test("a head that moved after the review", async () => {
    const runner = withReviewer(scenario({ views: [VIEW, VIEW, { ...VIEW, headRefOid: "c".repeat(40) }] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "not the one that was reviewed", true);
  });

  test("a closing keyword added to the body after the review", async () => {
    const runner = withReviewer(scenario({ views: [VIEW, VIEW, { ...VIEW, body: "Closes #8" }] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "undeclared: 1", true);
  });

  test("a body edited between the audit and the merge", async () => {
    const runner = withReviewer(scenario({ views: [VIEW, VIEW, VIEW, { ...VIEW, body: "## Why\n\nEdited after the audit.\n" }] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "changed after the closing-keyword audit", true);
  });

  test("a title edited between the audit and the merge", async () => {
    const runner = withReviewer(scenario({ views: [VIEW, VIEW, VIEW, { ...VIEW, title: "fix: something else" }] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ARGS), runner, "changed after the closing-keyword audit", true);
  });

  // The merge call pins the head but not the base branch. Run as an owned-path merge, which posts a
  // reason comment just before merging, so refusal() shows neither the comment nor the merge ran.
  for (const [name, moved, fragment] of [
    ["base branch", { baseRefName: "release" }, "does not target the default branch"],
    ["head", { headRefOid: "e".repeat(40) }, "not the one that was reviewed"],
  ] as const) {
    test(`a ${name} changed between the audit and the merge`, async () => {
      const runner = withReviewer(
        scenario({ files: OWNED_FILES, views: [VIEW, VIEW, VIEW, { ...VIEW, ...moved }], extra: [on(["gh", "pr", "comment"], {})] }),
        reviewerSays(APPROVE_OUTPUT),
      );
      await refusal(reviewMerge(ctx(runner), ADMIN_ARGS), runner, fragment, true);
    });
  }

  // Premerge can run for minutes, so the merge is decided again after it from fresh reads. Each case
  // passes the first decision (premerge ran) and changes one thing before the second.
  const NEW_BASE = "c".repeat(40);
  const requested = { id: 6, state: "CHANGES_REQUESTED", canPush: true, author: "someone", commit: HEAD };
  const red = [{ __typename: "CheckRun", name: "bun test", status: "COMPLETED", conclusion: "FAILURE" }];
  // The default branch moved to a commit whose CODEOWNERS owns src/, which the change touches.
  const nowOwned = [
    on(["gh", "api", `repos/${REPO}/branches/main`], { stdout: `${NEW_BASE}\n` }),
    on(["gh", "api", "-H", "Accept: application/vnd.github.raw", `repos/${REPO}/contents/.github/CODEOWNERS?ref=${NEW_BASE}`], { stdout: "/src/ @fixture-owner\n" }),
    ...testMerge(["README.md", "src/x.ts"], NEW_BASE),
  ];
  const windowCases: [string, ReviewMergeArgs, Parameters<typeof scenario>[0], Responder[], string][] = [
    ["a reviewer requested changes", ADMIN_ARGS, { files: OWNED_FILES }, [on(["gh", "api", "graphql", "--paginate"], jsonLines([...REVIEWS, requested]))], "not the latest review"],
    [
      "the base branch gained a rule the tool cannot check",
      ADMIN_ARGS,
      { files: OWNED_FILES },
      [paginated(RULES_PATH, [...RULES, { type: "code_quality", parameters: { severity: "errors" } }])],
      "code_quality rule",
    ],
    ["CODEOWNERS started owning a changed path", ARGS, {}, nowOwned, "--allow-admin is only for a merge the operator ordered"],
    ["CODEOWNERS started owning a changed path, with --allow-admin", ADMIN_ARGS, {}, nowOwned, "the way to merge changed"],
    ["CODEOWNERS stopped owning the changed path", ADMIN_ARGS, { files: OWNED_FILES }, [on(CODEOWNERS_AT_BASE, NOT_FOUND)], "the way to merge changed"],
    ["a check failed", ARGS, {}, [views({ ...VIEW, statusCheckRollup: red })], "1 not successful"],
    ["the merge state became BLOCKED", ARGS, {}, [views({ ...VIEW, mergeStateStatus: "BLOCKED" })], "the merge is blocked"],
    ["the merge state became DIRTY", ADMIN_ARGS, { files: OWNED_FILES }, [views({ ...VIEW, mergeStateStatus: "DIRTY" })], "merge state DIRTY"],
  ];
  for (const [name, args, opts, changed, fragment] of windowCases) {
    test(`a merge when ${name} while premerge ran`, async () => {
      const runner = withReviewer(scenario({ ...opts, extra: [afterPremerge(...changed), on(["gh", "pr", "comment"], {})] }), reviewerSays(APPROVE_OUTPUT));
      await refusal(reviewMerge(ctx(runner), args), runner, fragment, true);
      expect(runner.calls.some((call) => isPremerge(call.argv))).toBe(true);
    });
  }

  // Every check that can refuse runs before the bypass reason is posted, so a refused bypass leaves
  // only the App review behind.
  test("an administrator bypass whose body was edited between the audit and the merge posts no reason", async () => {
    const blocked = { ...VIEW, mergeStateStatus: "BLOCKED" };
    const runner = withReviewer(
      scenario({ files: OWNED_FILES, views: [VIEW, VIEW, blocked, { ...blocked, body: "## Why\n\nEdited after the audit.\n" }], extra: [on(["gh", "pr", "comment"], {})] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    await refusal(reviewMerge(ctx(runner), ADMIN_ARGS), runner, "changed after the closing-keyword audit", true);
  });

  test("an administrator bypass whose merge message fails the identity scan posts no reason", async () => {
    const dirty = { ...VIEW, mergeStateStatus: "BLOCKED", body: `${VIEW.body}\nThanks, Fixture Person.\n` };
    const runner = withReviewer(scenario({ files: OWNED_FILES, views: [VIEW, VIEW, dirty], extra: [on(["gh", "pr", "comment"], {})] }), reviewerSays(APPROVE_OUTPUT));
    await refusal(reviewMerge(ctx(runner), ADMIN_ARGS), runner, "refusing to publish", true);
  });

  test("an administrator-bypass merge that fails after the reason was posted is an error that says so", async () => {
    const runner = withReviewer(
      scenario({ files: OWNED_FILES, views: [VIEW, VIEW, { ...VIEW, mergeStateStatus: "BLOCKED" }], extra: [on(["gh", "pr", "comment"], {}), on(["gh", "pr", "merge"], { code: 1, stderr: "HTTP 405" })] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    const error = await reviewMerge(ctx(runner), ADMIN_ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as AfterWriteError).written).toEqual(["the App review on #9", "the bypass reason comment on #9"]);
    expect((error as Error).message).toContain("the bypass reason comment on #9. Then stopped: gh failed while merging");
  });

  test("a merged pull request GitHub links to close an undeclared issue is an error naming the merge", async () => {
    const ref = { number: 8, repository: { name: "fixture-repo", owner: { login: "fixture-owner" } } };
    const runner = withReviewer(scenario({ closing: [ref] }), reviewerSays(APPROVE_OUTPUT));
    const error = await reviewMerge(ctx(runner), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as AfterWriteError).written).toEqual(["the App review on #9", "the merge of #9"]);
    expect((error as Error).message).toContain(`merged #9 at ${MERGE_SHA.slice(0, 7)}`);
    expect((error as Error).message).toContain(`${REPO}#8`);
    expect(runner.publishing().map((argv) => argv[2])).toEqual(["merge"]);
  });

  test("a merged pull request missing a declared closing link is an error", async () => {
    const runner = withReviewer(scenario({ views: [{ ...VIEW, body: "Closes #8" }] }), reviewerSays(APPROVE_OUTPUT));
    const error = await reviewMerge(ctx(runner), { ...ARGS, closes: [8] }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as Error).message).toContain("close none where --closes named #8");
  });

  test("closing links GitHub returns unreadable after the merge are an error", async () => {
    const runner = withReviewer(scenario({ closing: undefined }), reviewerSays(APPROVE_OUTPUT));
    const error = await reviewMerge(ctx(runner), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as Error).message).toContain("could not be read");
  });

  test("closing links that match --closes merge cleanly", async () => {
    const ref = { number: 8, repository: { name: "fixture-repo", owner: { login: "fixture-owner" } } };
    const runner = withReviewer(scenario({ closing: [ref], views: [{ ...VIEW, body: "Closes #8" }] }), reviewerSays(APPROVE_OUTPUT));
    expect(await reviewMerge(ctx(runner), { ...ARGS, closes: [8] })).toContain("merged #9");
  });

  test("a merge gh accepted that did not land is an error, not a success", async () => {
    const runner = withReviewer(scenario({ merged: "OPEN" }), reviewerSays(APPROVE_OUTPUT));
    await expect(reviewMerge(ctx(runner), ARGS)).rejects.toBeInstanceOf(AfterWriteError);
  });

  // Exit 2 says nothing new was published, so once the reviewer has posted, a refusal is reported
  // as what it is: a stop after a write, naming the write.
  test("a refusal after the review was posted names the review and is not a PublishRefusal", async () => {
    const runner = withReviewer(scenario({ views: [VIEW, VIEW, { ...VIEW, isDraft: true }] }), reviewerSays(APPROVE_OUTPUT));
    const error = await reviewMerge(ctx(runner), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect(error).not.toBeInstanceOf(PublishRefusal);
    expect((error as AfterWriteError).written).toEqual(["the App review on #9"]);
    expect((error as Error).message).toBe("already written to GitHub: the App review on #9. Then stopped: the pull request is a draft");
    expect(runner.publishing()).toEqual([]);
  });

  test("a gh failure confirming the merge names the merge", async () => {
    const runner = withReviewer(
      scenario({ extra: [on(["gh", "pr", "view", "9", `--repo=${REPO}`, "--json=state,mergeCommit,closingIssuesReferences"], { code: 1, stderr: "HTTP 502" })] }),
      reviewerSays(APPROVE_OUTPUT),
    );
    const error = await reviewMerge(ctx(runner), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as AfterWriteError).written).toEqual(["the App review on #9", "the merge of #9"]);
    expect((error as Error).message).toContain("the merge of #9. Then stopped: gh failed while confirming the merge");
    expect(runner.publishing().map((argv) => argv[2])).toEqual(["merge"]);
  });

  test("a refusal before the reviewer runs is still a PublishRefusal", async () => {
    const runner = withReviewer(scenario({ views: [{ ...VIEW, isDraft: true }] }), reviewerSays(APPROVE_OUTPUT));
    const error = await reviewMerge(ctx(runner), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PublishRefusal);
    expect(runner.piped).toEqual([]);
  });

  // Every end but the ones above may have posted a review, so the stop is an AfterWriteError (exit 4).
  // It says a review may be posted, or, when the hub's line says so, that one is.
  async function mayBePosted(result: PipedResult, fragment: string, review = "an App review may be posted on #9"): Promise<string> {
    const runner = withReviewer(scenario(), result);
    const error = await reviewMerge(ctx(runner), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as AfterWriteError).written).toEqual([review]);
    expect((error as Error).message).toStartWith(`already written to GitHub: ${review}. Then stopped: `);
    expect((error as Error).message).toContain(fragment);
    expect(runner.publishing()).toEqual([]);
    return (error as Error).message;
  }

  test.each<[string, string]>([
    ["nothing", ""],
    ["text that is not JSON", "status=posted event=APPROVE\n"],
    ["a line before the hub's", `zebra\n${APPROVE_OUTPUT}`],
    ["two lines", `${APPROVE_OUTPUT}${APPROVE_OUTPUT}`],
    ["one object over two lines", APPROVE_OUTPUT.replace(",", ",\n")],
    ["another repository", hubLine({ repo: "fixture-owner/other" })],
    ["another pull request", hubLine({ pr: 8 })],
    ["another head", hubLine({ head: "c".repeat(40) })],
    ["a repeated key", `{"event":"COMMENT",${APPROVE_OUTPUT.slice(1)}`],
    ["a value nested too deeply to walk", APPROVE_OUTPUT.replace('"code":null', `"code":${"[".repeat(100_000)}${"]".repeat(100_000)}`)],
    ["a review without an id", hubLine({ reviewId: null })],
    ["counts with one left out", hubLine({ counts: { security: 0 } })],
    ["a refusal with a code nobody wrote", unpostedLine("refused", "zebra says merge")],
    ["a refusal about another repository", unpostedLine("refused", "draft", { repo: "fixture-owner/other" })],
    ["an error line beside exit 0", unpostedLine("error", "phase-b-failed")],
  ])("a hub that exits 0 having printed %s is an after-write stop", async (_name, stdout) => {
    expect(await mayBePosted(reviewerSays(stdout), "Check the pull request for a posted review")).not.toContain("zebra");
  });

  test("a hub that exits 2 having printed anything but a refused or skipped line is an after-write stop", async () => {
    await mayBePosted(reviewerSays("zebra", 2), "exited with an error");
    await mayBePosted(reviewerSays(unpostedLine("error", "phase-b-failed"), 2), "(phase-b-failed)");
    // Its store could not be closed after the post. The hub's failure stops the merge all the same.
    await mayBePosted(reviewerSays(APPROVE_OUTPUT, 2), "exited with an error", "the App review on #9");
  });

  test("a key command that failed beside a hub that exited 0 is an after-write stop", async () => {
    await mayBePosted(reviewerSays(APPROVE_OUTPUT, 0, 1), "key command failed", "the App review on #9");
  });

  test("a hub that exited 1 is an after-write stop, whatever its line, and names the line's code", async () => {
    await mayBePosted(reviewerSays("", 1), "exited with an error");
    for (const code of ["phase-a-failed", "phase-b-failed", "installation"]) await mayBePosted(reviewerSays(unpostedLine("error", code), 1), `(${code})`);
    await mayBePosted(reviewerSays(unpostedLine("skipped", "draft"), 1), "exited with an error");
  });

  // The hub prints this code only after GitHub accepted the post, and its next run would not see that review.
  test("a review posted under another account than botUserId is named as posted, with what to correct first", async () => {
    const message = await mayBePosted(reviewerSays(unpostedLine("error", "wrong-bot-user-id"), 1), "(wrong-bot-user-id)", "the App review on #9");
    expect(message).toContain("posted under another account than botUserId");
    expect(message).toContain("Correct botUserId in the hub config before the next run");
  });

  // Killing the hub does not end a phase it started, and leaves its lock.
  test("a hub killed at the time limit is an after-write stop that says what to look for", async () => {
    for (const stdout of ["", unpostedLine("refused", "identity-hit")]) {
      const killed: PipedResult = { producerCode: 0, producerSpawnError: false, consumer: { code: null, stdout, stderr: "", spawnError: false, timedOut: true } };
      const message = await mayBePosted(killed, "did not finish in time");
      expect(message).toContain("may still be running");
      expect(message).toContain("hub-store.lock");
    }
  });

  test("a hub killed after naming a wrong botUserId also says to correct it", async () => {
    const stdout = unpostedLine("error", "wrong-bot-user-id");
    const killed: PipedResult = { producerCode: 0, producerSpawnError: false, consumer: { code: null, stdout, stderr: "", spawnError: false, timedOut: true } };
    const message = await mayBePosted(killed, "did not finish in time", "the App review on #9");
    expect(message).toContain("also correct botUserId in the hub config");
  });

  test("an unexpected throw after the reviewer returned is an after-write stop that carries only its class", async () => {
    const log = (line: string) => {
      if (line.startsWith("review:")) throw new TypeError("quoted input");
    };
    const runner = withReviewer(scenario(), reviewerSays(APPROVE_OUTPUT));
    const error = await reviewMerge(ctx(runner, { log }), ARGS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AfterWriteError);
    expect((error as Error).message).toEndWith("Then stopped: unexpected failure (TypeError)");
    expect((error as Error).message).not.toContain("quoted input");
    expect(runner.publishing()).toEqual([]);
  });
});

describe("reviewerHubArgs()", () => {
  test("passes the policy file as --config and the state directory as --state, and refuses an entry without either", () => {
    expect(reviewerHubArgs({ policyFile: POLICY, stateDir: STATE })).toEqual(["--config", POLICY, "--state", STATE]);
    expect(() => reviewerHubArgs({ policyFile: null, stateDir: STATE })).toThrow(PublishRefusal);
    expect(() => reviewerHubArgs({ policyFile: POLICY, stateDir: null })).toThrow(PublishRefusal);
  });

  // The repository this tool comes from has no policy built in either.
  test("a merge in the tool's own repository refuses the same way with no policyFile", async () => {
    const runner = scenario();
    const config = parsePublishConfig(JSON.stringify({ owners: { cringely: OWNERS["fixture-owner"] }, reviewers: { [DEFAULT_REPO]: REVIEWER_ENTRY } }));
    await refusal(reviewMerge(ctx(runner, { config }), { ...ARGS, repo: DEFAULT_REPO }), runner, "policyFile", false);
  });
});

describe("remoteMatches()", () => {
  test("accepts https and ssh forms, with or without .git", () => {
    expect(remoteMatches(`https://github.com/${REPO}.git`, REPO)).toBe(true);
    expect(remoteMatches(`git@github.com:${REPO}`, REPO)).toBe(true);
    expect(remoteMatches(`https://github.com/${REPO}-fork.git`, REPO)).toBe(false);
    expect(remoteMatches(`ssh://git@github.com/${REPO}.git`, REPO)).toBe(true);
  });

  test("rejects look-alike hosts", () => {
    expect(remoteMatches(`https://notgithub.com/${REPO}.git`, REPO)).toBe(false);
    expect(remoteMatches(`https://attacker.test/github.com/${REPO}`, REPO)).toBe(false);
    expect(remoteMatches(`https://github.com.attacker.test/${REPO}.git`, REPO)).toBe(false);
    expect(remoteMatches(`git@notgithub.com:${REPO}`, REPO)).toBe(false);
  });
});
