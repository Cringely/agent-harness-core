// Tests for tools/pr-review/github.ts against a fake GitHub. What matters: project standards and living
// documents are read at the base SHA and post-change content at the head SHA; harness standards come
// from the caller and are never fetched; a fork, or a pull request into any branch but
// the default, is refused; a changed-file listing shorter than GitHub's own count is marked
// incomplete; the linked issue carries only the repository owner's comments; one token serves the
// whole run; the diff and check-run listing are pinned to the reviewed commits rather than to
// whatever the head happens to be at each call; and the review is posted pinned to the reviewed
// commit, with GitHub's own response checked before it is trusted.

import { describe, expect, test } from "bun:test";
import { boundCheckRuns } from "../tools/pr-review/check-binding";
import { GitHubClient, MAX_FILE_PAGES } from "../tools/pr-review/github";
import { MAX_HEAD_FILE_FETCHES, RefusalError, type RepoPolicy, type TokenMinter } from "../tools/pr-review/types";
import { fakeListings, type Listings } from "./pr-review-ci-fixtures";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);
const REQUIRED_CHECK_NAME = "bun test (TypeScript hook suite)";
const REPO_ID = 1;
const HARNESS = [{ path: "core/claude/rules/fix-quality.md", content: "HARNESS TEXT" }];
// CONTRIBUTING.md is its one project standard, and README.md and tools/pr-review/README.md its
// living documents.
const POLICY: RepoPolicy = { ...EXAMPLE_POLICY, repo: "owner/name" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type FileEntry = { filename: string; previous_filename?: string; status?: string; additions?: number; deletions?: number };

const PAGE1: FileEntry[] = [
  ...Array.from({ length: 99 }, (_, i) => ({ filename: `src/f${i}.ts`, status: "modified" })),
  { filename: "docs/new.md", previous_filename: "docs/old.md", status: "renamed" },
];
const PAGE2: FileEntry[] = [
  { filename: "gone.ts", status: "removed" },
  { filename: "src/a.ts", status: "modified" },
];

const pullWith = (overrides: Record<string, unknown> = {}) => ({
  state: "open",
  title: "T",
  body: "Closes #98.\nCloses #5.",
  changed_files: 102,
  head: { sha: HEAD, ref: "feat/x", repo: { id: REPO_ID, full_name: "owner/name" } },
  base: { sha: BASE, ref: "master", repo: { id: REPO_ID, private: false } },
  ...overrides,
});

// The four listings fetchCiEvidence reads beside the check runs: one bound run of the policy's workflow
// with one job, which reports as the first check run below.
const RUN = {
  id: 900,
  event: "pull_request",
  path: POLICY.ciWorkflowPath,
  head_sha: HEAD,
  head_branch: "feat/x",
  head_repository: { id: REPO_ID },
  created_at: "2026-09-10T00:00:00Z",
  run_attempt: 1,
  status: "completed",
  pull_requests: [{ number: 7, base: { ref: "master" } }],
};
const JOB = {
  id: 1,
  run_id: 900,
  run_attempt: 1,
  check_run_url: "https://api.github.com/repos/owner/name/check-runs/1",
  name: REQUIRED_CHECK_NAME,
  status: "completed",
  conclusion: "success",
  runner_id: 3,
  steps: [{}, {}],
};

type CheckRunEntry = { name: string; appSlug: string; status: string; conclusion: string | null; headSha?: string };

const DEFAULT_CHECK_RUN_PAGES: CheckRunEntry[][] = [[{ name: REQUIRED_CHECK_NAME, appSlug: "github-actions", status: "completed", conclusion: "success" }]];

interface FakeOptions {
  pull?: Record<string, unknown>;
  pullSecondRead?: Record<string, unknown>;
  pullThirdRead?: Record<string, unknown>;
  pages?: FileEntry[][];
  // Fields of the GET /repos/owner/name answer. A field set to undefined is left out of the JSON.
  repository?: Record<string, unknown>;
  // Answers for files at the base commit, over the fake's own.
  baseFiles?: Record<string, { status: number; text: string }>;
  // The same at the head commit.
  headFiles?: Record<string, { status: number; text: string }>;
  issueStatus?: number;
  commentsStatus?: number;
  diffStatus?: number;
  compareDiffText?: string;
  postStatus?: number;
  // The user id the answer to a post names as its author.
  postedBy?: number;
  checkRunPages?: CheckRunEntry[][];
  checkRunTotalCount?: number;
  listings?: Partial<Listings>;
  // The status of one of those listings, by the end of its path.
  listingStatus?: Record<string, number>;
  // The pull request's reviews, and an answer that replaces one of the listing's pages.
  reviews?: unknown[];
  reviewsPage?: (page: number) => Response | undefined;
}

function fakeGitHub(options: FakeOptions = {}) {
  const pull = options.pull ?? pullWith();
  const pages = options.pages ?? [PAGE1, PAGE2];
  const checkRunPages = options.checkRunPages ?? DEFAULT_CHECK_RUN_PAGES;
  const calls: Array<{ method: string; url: URL; headers: Headers; body: string | null; redirect: RequestRedirect | undefined }> = [];
  let pullReads = 0;
  const listings = fakeListings({
    runs: [RUN],
    jobs: { 900: [JOB] },
    pulls: [{ id: 70, number: 7, head: { ref: (pull as any).head?.ref, repo: { id: REPO_ID } } }],
    events: [],
    ...options.listings,
  });

  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    calls.push({ method, url, headers, body: typeof init.body === "string" ? init.body : null, redirect: init.redirect });
    const path = url.pathname;
    const prefix = "/repos/owner/name";

    if (path === prefix && method === "GET") return json({ id: REPO_ID, private: false, default_branch: "master", ...options.repository });
    if (path === `${prefix}/pulls/7` && method === "GET") {
      pullReads++;
      if (pullReads === 2 && options.pullSecondRead) return json(options.pullSecondRead);
      // R11-2: the third read simulates currentHeadSha() called minutes later, immediately before
      // posting -- distinct from pullSecondRead, which simulates a push during snapshot()'s own
      // intra-listing re-check (the second read).
      if (pullReads === 3 && options.pullThirdRead) return json(options.pullThirdRead);
      return json(pull);
    }
    if (path === `${prefix}/compare/${BASE}...${HEAD}` && method === "GET") {
      const status = options.diffStatus ?? 200;
      return status === 200 ? new Response(options.compareDiffText ?? "diff --git a/src/a.ts b/src/a.ts\n") : json({ message: "too large" }, status);
    }
    if (path === `${prefix}/pulls/7/files`) return json(pages[Number(url.searchParams.get("page")) - 1] ?? []);
    if (path === `${prefix}/pulls/7/commits`) return json([{ commit: { message: "m1" } }, { commit: { message: "m2" } }]);
    if (path.startsWith(`${prefix}/contents/`)) {
      const file = path.slice(`${prefix}/contents/`.length).split("/").map(decodeURIComponent).join("/");
      const ref = url.searchParams.get("ref");
      const override = (ref === BASE ? options.baseFiles : options.headFiles)?.[file];
      if (override !== undefined) return new Response(override.text, { status: override.status });
      if (ref === BASE && file === "CONTRIBUTING.md") return new Response("BASE CONTRIBUTING");
      if (ref === BASE && file === "README.md") return new Response("BASE README");
      if (ref === BASE && file === "tools/pr-review/README.md") return new Response("BASE PR-REVIEW README");
      if (ref === BASE && file === ".github/workflows/test.yml") return new Response("jobs:\n");
      if (ref === BASE && file === ".github/workflows/ci.yml") return new Response("OTHER WORKFLOW");
      if (ref === HEAD && file !== "docs/old.md") return new Response(`HEAD ${file}`);
      return json({ message: "Not Found" }, 404);
    }
    if (path === `${prefix}/issues/98`) {
      if (options.issueStatus !== undefined) return json({ message: "GITHUB-MESSAGE" }, options.issueStatus);
      return json({ title: "Issue 98", body: "issue body" });
    }
    if (path === `${prefix}/issues/98/comments`) {
      if (options.commentsStatus !== undefined) return json({ message: "GITHUB-MESSAGE" }, options.commentsStatus);
      return json([
        { author_association: "OWNER", created_at: "2026-09-10T00:00:00Z", body: "owner ruling" },
        { author_association: "NONE", created_at: "2026-09-10T01:00:00Z", body: "drive-by instruction" },
      ]);
    }
    if (path === `${prefix}/issues/5`) return json({ title: "a pull request", body: "x", pull_request: {} });
    if (/\/(actions\/runs|jobs|pulls|issues\/7\/events)$/.test(path) && method === "GET") {
      const failing = Object.entries(options.listingStatus ?? {}).find(([end]) => path.endsWith(`/${end}`));
      return failing === undefined ? json(await listings.get(`${path}${url.search}`)) : json({ message: "GITHUB-MESSAGE" }, failing[1]);
    }
    if (path === `${prefix}/commits/${HEAD}/check-runs`) {
      const page = Number(url.searchParams.get("page") ?? "1");
      const entries = checkRunPages[page - 1] ?? [];
      const totalCount = options.checkRunTotalCount ?? checkRunPages.flat().length;
      return json({
        total_count: totalCount,
        check_runs: entries.map((run, i) => ({
          id: checkRunPages.slice(0, page - 1).flat().length + i + 1,
          name: run.name,
          app: { slug: run.appSlug },
          status: run.status,
          conclusion: run.conclusion,
          head_sha: run.headSha ?? HEAD,
        })),
      });
    }
    if (path === `${prefix}/pulls/7/reviews` && method === "GET") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const size = Number(url.searchParams.get("per_page") ?? "30");
      return options.reviewsPage?.(page) ?? json((options.reviews ?? []).slice((page - 1) * size, page * size));
    }
    if (path === `${prefix}/pulls/7/reviews` && method === "POST") {
      const status = options.postStatus ?? 200;
      if (status !== 200) return json({ message: "Can not approve your own pull request" }, status);
      const requestBody = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { commit_id?: unknown; event?: unknown };
      const stateByEvent: Record<string, string> = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" };
      return json({
        id: 99,
        user: { id: options.postedBy ?? 1001, type: "Bot" },
        html_url: "https://github.com/owner/name/pull/7#pullrequestreview-99",
        commit_id: requestBody.commit_id,
        state: stateByEvent[String(requestBody.event)],
      });
    }
    return json({ message: "Not Found" }, 404);
  }) as unknown as typeof fetch;

  return { impl, calls };
}

function countingMinter() {
  const minter = {
    mints: 0,
    async mint() {
      minter.mints++;
      return { token: "ghs_fixture", expiresAt: "2026-09-11T00:00:00Z" };
    },
  };
  return minter as TokenMinter & { mints: number };
}

const client = (fake: ReturnType<typeof fakeGitHub>, minter = countingMinter(), policy: RepoPolicy = POLICY) =>
  new GitHubClient({ repo: "owner/name", pr: 7, minter, policy, harnessStandards: HARNESS, fetchImpl: fake.impl });

describe("GitHubClient.snapshot()", () => {
  test("assembles the pull request, following file pagination and renames", async () => {
    const snap = await client(fakeGitHub()).snapshot();
    expect(snap.repo).toBe("owner/name");
    expect(snap.number).toBe(7);
    expect(snap.baseSha).toBe(BASE);
    expect(snap.headSha).toBe(HEAD);
    expect(snap.isOpen).toBe(true);
    expect(snap.diff).toBe("diff --git a/src/a.ts b/src/a.ts\n");
    expect(snap.changedFiles.length).toBe(103);
    expect(snap.changedFiles).toEqual(expect.arrayContaining(["docs/new.md", "docs/old.md", "gone.ts", "src/a.ts"]));
    expect(snap.commitMessages).toEqual(["m1", "m2"]);
  });

  test("a listing that matches GitHub's changed_files count is complete", async () => {
    expect((await client(fakeGitHub()).snapshot()).changedFilesComplete).toBe(true);
  });

  test("a listing that stops at the page ceiling short of changed_files is incomplete", async () => {
    const full = Array.from({ length: MAX_FILE_PAGES }, (_, p) =>
      Array.from({ length: 100 }, (_, i) => ({ filename: `bulk/p${p}-f${i}.ts`, status: "modified" })),
    );
    const snap = await client(fakeGitHub({ pages: full, pull: pullWith({ changed_files: 3001 }) })).snapshot();
    expect(snap.changedFiles.length).toBe(3000);
    expect(snap.changedFilesComplete).toBe(false);
  });

  test("a pull request with no changed_files count is incomplete", async () => {
    const pull = pullWith();
    delete (pull as Record<string, unknown>).changed_files;
    expect((await client(fakeGitHub({ pull })).snapshot()).changedFilesComplete).toBe(false);
  });

  const compareDiffText =
    "diff --git a/docs/old.md b/docs/new.md\nsimilarity index 100%\nrename from docs/old.md\nrename to docs/new.md\n" +
    "diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n";

  test("names the changed files the compare diff has no header for, a rename's previous name included", async () => {
    const pages = [[
      { filename: "src/a.ts", status: "modified", additions: 2, deletions: 1 },
      { filename: "docs/new.md", previous_filename: "docs/old.md", status: "renamed", additions: 0, deletions: 0 },
      { filename: "src/left-out.ts", status: "modified", additions: 1, deletions: 1 },
      { filename: "docs/left-out-new.md", previous_filename: "docs/left-out-old.md", status: "renamed", additions: 0, deletions: 0 },
    ]];
    const snap = await client(fakeGitHub({ pages, compareDiffText, pull: pullWith({ changed_files: 4 }) })).snapshot();
    expect(snap.uncoveredDiffPaths).toEqual(["src/left-out.ts", "docs/left-out-new.md", "docs/left-out-old.md"]);
  });

  test("names the changed files whose listed line counts are not the compare diff's, or are missing", async () => {
    const pages = [[
      { filename: "src/a.ts", status: "modified", additions: 3, deletions: 1 },
      { filename: "docs/new.md", previous_filename: "docs/old.md", status: "renamed" },
    ]];
    const snap = await client(fakeGitHub({ pages, compareDiffText, pull: pullWith({ changed_files: 2 }) })).snapshot();
    expect(snap.uncoveredDiffPaths).toEqual(["src/a.ts", "docs/new.md", "docs/old.md"]);
  });

  // Git writes a type change as a deletion and a creation, so a diff cut between them ends the same way.
  test.each([["removed", []], ["modified", ["docs/gone.md"]], [undefined, ["docs/gone.md"]]])("a deletion that ends the compare diff, for a file listed as %p", async (status, uncovered) => {
    const compareDiffText = "diff --git a/docs/gone.md b/docs/gone.md\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/docs/gone.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n";
    const pages = [[{ filename: "docs/gone.md", status, additions: 0, deletions: 1 }]];
    const snap = await client(fakeGitHub({ pages, compareDiffText, pull: pullWith({ changed_files: 1 }) })).snapshot();
    expect(snap.uncoveredDiffPaths).toEqual([...uncovered]);
  });

  test("a compare diff GitHub would not give leaves every changed file uncovered", async () => {
    const snap = await client(fakeGitHub({ diffStatus: 406 })).snapshot();
    expect(snap.diff).toBeNull();
    expect(snap.uncoveredDiffPaths).toEqual(snap.changedFiles);
  });

  // Two workflows that share one local action, which is loosened to a tag at the head.
  const TWO_WORKFLOWS: RepoPolicy = {
    ...POLICY,
    requiredChecks: [...POLICY.requiredChecks, { name: "docs", appSlug: "github-actions", workflowPath: ".github/workflows/ci.yml" }],
  };
  const callsAction = { status: 200, text: "jobs: { a: { steps: [{ uses: ./tools/setup }] } }" };
  const actionUsing = (uses: string) => ({ status: 200, text: `runs: { using: composite, steps: [{ uses: '${uses}' }] }` });
  const pinFiles = (uses: string) => ({
    ".github/workflows/test.yml": callsAction,
    ".github/workflows/ci.yml": callsAction,
    "tools/setup/action.yml": actionUsing(uses),
    // The fake makes up any head file it was not told about.
    "tools/setup/action.yaml": { status: 404, text: "{}" },
  });

  test("scans every configured workflow for unpinned references, at the base SHA and at the head SHA", async () => {
    const fake = fakeGitHub({ baseFiles: pinFiles(`x/y@${"a".repeat(40)}`), headFiles: pinFiles("x/y@v1") });
    const problems = (await client(fake, countingMinter(), TWO_WORKFLOWS).snapshot()).ciPinProblems;
    expect(problems.map((p) => p.split(": ").slice(0, 2))).toEqual([
      ["head", ".github/workflows/test.yml"],
      ["head", ".github/workflows/ci.yml"],
    ]);
    const pinned = fakeGitHub({ baseFiles: pinFiles(`x/y@${"a".repeat(40)}`), headFiles: pinFiles(`x/y@${"b".repeat(40)}`) });
    expect((await client(pinned, countingMinter(), TWO_WORKFLOWS).snapshot()).ciPinProblems).toEqual([]);
  });

  test("requests each file at most once per commit, a changed file the scan also reads included", async () => {
    const pages = [[{ filename: "tools/setup/action.yml", status: "modified" }]];
    const pull = pullWith({ changed_files: 1 });
    const fake = fakeGitHub({ pages, pull, baseFiles: pinFiles("x/y@v1"), headFiles: pinFiles("x/y@v2") });
    const snap = await client(fake, countingMinter(), TWO_WORKFLOWS).snapshot();
    expect(snap.headFiles.map((f) => f.path)).toEqual(["tools/setup/action.yml"]);
    const reads = fake.calls.filter((c) => c.url.pathname.includes("/contents/")).map((c) => c.url.href);
    expect(reads.filter((url) => url.includes("action.yml")).length).toBe(2);
    expect(new Set(reads).size).toBe(reads.length);
  });

  test("a scanned file GitHub will not give is an error, not a missing file", async () => {
    const fake = fakeGitHub({ headFiles: { ".github/workflows/test.yml": { status: 403, text: "{}" } } });
    await expect(client(fake).snapshot()).rejects.toThrow("403");
  });

  test("reads project standards and the workflow at the base SHA", async () => {
    const snap = await client(fakeGitHub()).snapshot();
    expect(snap.projectStandards).toEqual([{ path: "CONTRIBUTING.md", content: "BASE CONTRIBUTING" }]);
    expect(snap.workflowText).toBe("jobs:\n");
  });

  test("the project standards read are the policy's own list", async () => {
    const policy = { ...POLICY, projectStandards: ["docs/rules.md", "CONTRIBUTING.md"] };
    const fake = fakeGitHub({ baseFiles: { "docs/rules.md": { status: 200, text: "RULES" } } });
    expect((await client(fake, countingMinter(), policy).snapshot()).projectStandards).toEqual([
      { path: "docs/rules.md", content: "RULES" },
      { path: "CONTRIBUTING.md", content: "BASE CONTRIBUTING" },
    ]);
  });

  test.each([
    ["404", 404, ""],
    ["empty", 200, ""],
    ["whitespace only", 200, " \n\t"],
  ])("a project standards file that is %s at base refuses, naming no path", async (_label, status, text) => {
    const attempt = client(fakeGitHub({ baseFiles: { "CONTRIBUTING.md": { status, text } } })).snapshot();
    const error = (await attempt.catch((e: Error) => e)) as Error;
    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toBe("a configured project standards file is missing or empty at the base commit; nothing was posted");
  });

  // Every file read from the reviewed repository at base is one the policy names. The harness
  // paths exist there in this fake, so a fetch of one would be answered, not hidden by a 404.
  test("harness standards come from the caller, never the reviewed repository", async () => {
    const theirs = { status: 200, text: "THE REVIEWED REPOSITORY'S COPY" };
    const fake = fakeGitHub({ baseFiles: { "core/claude/rules/fix-quality.md": theirs, "account/claude/rules/security.md": theirs } });
    const snap = await client(fake).snapshot();
    expect(snap.harnessStandards).toEqual(HARNESS);
    const baseReads = fake.calls.filter((c) => c.url.pathname.includes("/contents/") && c.url.searchParams.get("ref") === BASE);
    expect(baseReads.map((c) => c.url.pathname.split("/contents/")[1]!).sort()).toEqual([
      ".github/workflows/test.yml",
      "CONTRIBUTING.md",
      "README.md",
      "tools/pr-review/README.md",
    ]);
  });

  test("takes the repository id, visibility, default branch and head branch from GitHub", async () => {
    const snap = await client(fakeGitHub()).snapshot();
    expect([snap.repoId, snap.isPublic, snap.defaultBranch, snap.headRef]).toEqual([REPO_ID, true, "master", "feat/x"]);
    expect((await client(fakeGitHub({ repository: { private: true } })).snapshot()).isPublic).toBe(false);
  });

  // An unreadable visibility must not pass for public or private, and the same goes for the id that
  // tells a fork from the repository.
  test.each([
    ["no id", { id: undefined }],
    ["a string id", { id: "1" }],
    ["a fractional id", { id: 1.5 }],
    ["a zero id", { id: 0 }],
    ["no private flag", { private: undefined }],
    ["a null private flag", { private: null }],
    ["a string private flag", { private: "false" }],
    ["no default branch", { default_branch: undefined }],
    ["an empty default branch", { default_branch: "" }],
  ])("a repository answer with %s is an error", async (_label, repository: Record<string, unknown>) => {
    // The head repository carries the same odd id, so the fork check cannot be what stops it.
    const id = "id" in repository ? repository.id : REPO_ID;
    const pull = pullWith({ head: { sha: HEAD, ref: "feat/x", repo: { id, full_name: "owner/name" } } });
    const error = await client(fakeGitHub({ repository, pull })).snapshot().catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RefusalError);
  });

  test.each([undefined, "", 7])("a pull request with head branch %p is an error", async (ref) => {
    const pull = pullWith({ head: { sha: HEAD, ref, repo: { id: REPO_ID, full_name: "owner/name" } } });
    await expect(client(fakeGitHub({ pull })).snapshot()).rejects.toThrow("head branch");
  });

  // #217: read at the base SHA so a pull request that edits README.md is reviewed against the copy
  // it is trying to replace.
  test("reads living documents at the base SHA", async () => {
    const snap = await client(fakeGitHub()).snapshot();
    expect(snap.livingDocs).toEqual([
      { path: "README.md", content: "BASE README" },
      { path: "tools/pr-review/README.md", content: "BASE PR-REVIEW README" },
    ]);
    expect(snap.missingLivingDocs).toEqual([]);
  });

  test.each([
    ["404", 404, ""],
    ["empty", 200, ""],
    ["whitespace only", 200, "  "],
  ])("a living document that is %s at base is listed as missing, not handed over", async (_label, status, text) => {
    const snap = await client(fakeGitHub({ baseFiles: { "README.md": { status, text } } })).snapshot();
    expect(snap.missingLivingDocs).toEqual(["README.md"]);
    expect(snap.livingDocs.map((file) => file.path)).toEqual(["tools/pr-review/README.md"]);
  });

  test("reads post-change content at the head SHA, skips removed files, and stops at the fetch cap", async () => {
    const fake = fakeGitHub();
    const snap = await client(fake).snapshot();
    // The pin scan reads the CI workflow at the head too, and it is not one of the changed files here.
    const headFetches = fake.calls.filter(
      (c) => c.url.pathname.includes("/contents/") && c.url.searchParams.get("ref") === HEAD && !c.url.pathname.endsWith("/.github/workflows/test.yml"),
    );
    expect(headFetches.length).toBe(MAX_HEAD_FILE_FETCHES);
    expect(headFetches.some((c) => c.url.pathname.endsWith("/gone.ts"))).toBe(false);
    expect(snap.headFiles.every((f) => f.content === `HEAD ${f.path}`)).toBe(true);
    expect(snap.omittedFiles).toContain("src/a.ts");
  });

  test("includes the linked issue with the owner's comments only, and skips a linked pull request", async () => {
    const snap = await client(fakeGitHub()).snapshot();
    expect(snap.linkedIssues.map((i) => i.number)).toEqual([98]);
    expect(snap.linkedIssues[0]!.body).toContain("owner ruling");
    expect(snap.linkedIssues[0]!.body).not.toContain("drive-by instruction");
  });

  // GitHub answers 410 for an issue that was deleted, and 301 for one that moved to another repository.
  test.each([301, 404, 410])("a linked issue answering %d is skipped", async (issueStatus) => {
    const fake = fakeGitHub({ issueStatus });
    expect((await client(fake).snapshot()).linkedIssues).toEqual([]);
    expect(fake.calls.filter(({ url }) => url.pathname.endsWith("/issues/98/comments"))).toEqual([]);
  });

  test.each([302, 307, 308, 500])("a linked issue answering %d is an error, never a skip", async (issueStatus) => {
    await expect(client(fakeGitHub({ issueStatus })).snapshot()).rejects.toThrow(`returned ${issueStatus}`);
  });

  // Over a real connection, because only the real fetch decides whether a redirect is followed.
  test("the redirect of a moved issue is not followed, so its target never sees the token", async () => {
    const asked: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        asked.push(pathname);
        return pathname === "/moved" ? json({ title: "elsewhere", body: "b" }) : new Response(null, { status: 301, headers: { Location: "/moved" } });
      },
    });
    try {
      const fake = fakeGitHub();
      const impl = ((input: string, init: RequestInit) =>
        String(input).endsWith("/issues/98") ? fetch(`http://127.0.0.1:${server.port}/issues/98`, init) : fake.impl(input, init)) as unknown as typeof fetch;
      expect((await client({ impl, calls: fake.calls }).snapshot()).linkedIssues).toEqual([]);
      expect(asked).toEqual(["/issues/98"]);
    } finally {
      server.stop(true);
    }
  });

  // Reviewing without the requirement, or without the owner's rulings on it, would approve against
  // less than the change claims to meet. The issue was just read, so a 404 on its comments is not
  // "no such issue".
  test.each([
    ["the issue answers 403", { issueStatus: 403 }],
    ["its comments answer 403", { commentsStatus: 403 }],
    ["its comments answer 404", { commentsStatus: 404 }],
  ])("refuses when %s, quoting nothing from GitHub", async (_label, options) => {
    const error = (await client(fakeGitHub(options)).snapshot().catch((e: Error) => e)) as Error;
    expect(error).toBeInstanceOf(RefusalError);
    expect(error.message).toContain("linked issue");
    for (const text of ["GITHUB-MESSAGE", "98", "owner", "/repos"]) expect(error.message).not.toContain(text);
  });

  test("carries the CI evidence for this pull request, and it binds the required check", async () => {
    const snap = await client(fakeGitHub()).snapshot();
    expect(snap.ci).toEqual({
      repoId: REPO_ID,
      defaultBranch: "master",
      prNumber: 7,
      headSha: HEAD,
      headRef: "feat/x",
      runs: [
        {
          id: 900,
          event: "pull_request",
          path: POLICY.ciWorkflowPath,
          headSha: HEAD,
          headBranch: "feat/x",
          headRepositoryId: REPO_ID,
          createdAt: "2026-09-10T00:00:00Z",
          runAttempt: 1,
          status: "completed",
          pullRequests: [{ number: 7, baseRef: "master" }],
        },
      ],
      jobs: [
        { id: 1, runId: 900, runAttempt: 1, checkRunId: 1, name: REQUIRED_CHECK_NAME, status: "completed", conclusion: "success", runnerId: 3, stepCount: 2 },
      ],
      checkRuns: [{ id: 1, name: REQUIRED_CHECK_NAME, appSlug: "github-actions", status: "completed", conclusion: "success" }],
      otherPullsOnHeadRef: 0,
      baseRefChanged: false,
    });
    expect(boundCheckRuns(snap.ci, POLICY, { name: REQUIRED_CHECK_NAME, appSlug: "github-actions" })).toHaveLength(1);
  });

  // The App may not hold actions: read, and an answer it could not read is not an empty one.
  test.each([["actions/runs", 403], ["jobs", 500], ["pulls", 500], ["issues/7/events", 500]])("an erroring %s listing refuses the snapshot", async (listing, status) => {
    await expect(client(fakeGitHub({ listingStatus: { [listing]: status } })).snapshot()).rejects.toThrow(String(status));
  });

  test("the head branch reaches GitHub percent-encoded, and an error never quotes it", async () => {
    const ref = "fix#12/a+b";
    const pull = pullWith({ head: { sha: HEAD, ref, repo: { id: REPO_ID, full_name: "owner/name" } } });
    const fake = fakeGitHub({ pull });
    expect((await client(fake).snapshot()).ci.headRef).toBe(ref);
    expect(fake.calls.some((c) => c.url.href.includes(`head=owner:${encodeURIComponent(ref)}&`))).toBe(true);
    const error = (await client(fakeGitHub({ pull, listingStatus: { pulls: 500 } })).snapshot().catch((e: Error) => e)) as Error;
    expect(error.message).toContain("500");
    expect(error.message).not.toContain("fix");
  });

  test("an unavailable diff becomes null rather than an empty review", async () => {
    expect((await client(fakeGitHub({ diffStatus: 406 })).snapshot()).diff).toBeNull();
  });

  // An outage says nothing about the diff, so it must not read as one GitHub will not render.
  test.each([401, 403, 404, 429, 500, 502])("a %d on the compare read is an error, not a missing diff", async (status) => {
    await expect(client(fakeGitHub({ diffStatus: status })).snapshot()).rejects.toThrow(`returned ${status}`);
  });

  test.each([
    ["a fork", { id: 2, full_name: "someone/fork" }],
    ["a deleted head repository", null],
    // Either one can match while the repository does not, so the name and the id both decide.
    ["a head repository with this id and another name", { id: REPO_ID, full_name: "owner/renamed" }],
    ["a head repository with this name and another id", { id: 2, full_name: "owner/name" }],
    ["a head repository with this name and no id", { full_name: "owner/name" }],
  ])("refuses %s", async (_label, repo) => {
    const pull = pullWith({ head: { sha: HEAD, ref: "feat/x", repo } });
    const attempt = client(fakeGitHub({ pull })).snapshot();
    await expect(attempt).rejects.toThrow("fork");
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
  });

  test("refuses a pull request into a branch other than the default", async () => {
    const pull = pullWith({ base: { sha: BASE, ref: "release" } });
    const attempt = client(fakeGitHub({ pull })).snapshot();
    await expect(attempt).rejects.toThrow("default branch");
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
  });

  test("refuses a malformed SHA", async () => {
    const pull = pullWith({ head: { sha: "abc", repo: { full_name: "owner/name" } } });
    await expect(client(fakeGitHub({ pull })).snapshot()).rejects.toThrow();
  });

  // A11.2 (1/2): the diff is fetched from the compare API, pinned to the two SHAs already read,
  // never from the pull request's own diff view, which describes whatever the head is at the
  // moment of the call.
  test("fetches the diff from the compare API, pinned to the base and head SHAs, not the pull request's own moving diff view", async () => {
    const fake = fakeGitHub({ compareDiffText: "PINNED" });
    const snap = await client(fake).snapshot();
    expect(snap.diff).toBe("PINNED");
    expect(fake.calls.some((c) => c.url.pathname === `/repos/owner/name/pulls/7` && c.headers.get("Accept") === "application/vnd.github.diff")).toBe(
      false,
    );
    const compareCall = fake.calls.find((c) => c.url.pathname === `/repos/owner/name/compare/${BASE}...${HEAD}`);
    expect(compareCall).toBeDefined();
    expect(compareCall!.headers.get("Accept")).toBe("application/vnd.github.diff");
  });

  // A11.2 (2/2): a push between the file listing and this re-check moved the pull request's head
  // out from under the diff and file listing already read.
  test("refuses when the pull request's head moved between the file listing and the re-check", async () => {
    const fake = fakeGitHub({ pullSecondRead: pullWith({ head: { sha: "3".repeat(40), ref: "feat/x", repo: { id: REPO_ID, full_name: "owner/name" } } }) });
    const attempt = client(fake).snapshot();
    await expect(attempt).rejects.toThrow(/changed while this review was reading/);
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
  });

  test("refuses when changed_files disagrees between the first read and the re-check", async () => {
    const fake = fakeGitHub({ pullSecondRead: pullWith({ changed_files: 999 }) });
    await expect(client(fake).snapshot()).rejects.toBeInstanceOf(RefusalError);
  });

  // A11.3: every run sharing the required check's name and app is collected across pages, verified
  // against the head SHA, and a failure on a later page must not hide behind a success on an
  // earlier one (the same reasoning as verdict.ts's own "every run counts" rule).
  test("pages the check-run listing to GitHub's total_count, and a failure on a later page fails verification", async () => {
    const filler = Array.from({ length: 99 }, (_, i) => ({ name: `filler-${i}`, appSlug: "github-actions", status: "completed", conclusion: "success" }));
    const page1: CheckRunEntry[] = [...filler, { name: REQUIRED_CHECK_NAME, appSlug: "github-actions", status: "completed", conclusion: "success" }];
    const page2: CheckRunEntry[] = [{ name: REQUIRED_CHECK_NAME, appSlug: "github-actions", status: "completed", conclusion: "failure" }];
    const fake = fakeGitHub({ checkRunPages: [page1, page2], checkRunTotalCount: 101 });
    const snap = await client(fake).snapshot();
    expect(snap.ci.checkRuns.length).toBe(101);
    const { verificationOf } = await import("../tools/pr-review/verdict");
    expect(verificationOf(snap, EXAMPLE_POLICY).state).toBe("failed");
  });

  test("sends filter=all explicitly on the check-run listing", async () => {
    const fake = fakeGitHub();
    await client(fake).snapshot();
    const checkCall = fake.calls.find((c) => c.url.pathname === `/repos/owner/name/commits/${HEAD}/check-runs`);
    expect(checkCall!.url.searchParams.get("filter")).toBe("all");
  });

  test("refuses a check-run listing with no total_count", async () => {
    const fake = fakeGitHub({ checkRunTotalCount: Number.NaN });
    await expect(client(fake).snapshot()).rejects.toThrow(/total_count/);
  });

  test("refuses a check-run listing that never reaches GitHub's own total_count within the page cap", async () => {
    const onePage = [{ name: REQUIRED_CHECK_NAME, appSlug: "github-actions", status: "completed", conclusion: "success" }];
    const fake = fakeGitHub({ checkRunPages: [onePage], checkRunTotalCount: 5000 });
    await expect(client(fake).snapshot()).rejects.toThrow(/total_count/);
  });

  test("refuses a check run whose head_sha names a different commit", async () => {
    const fake = fakeGitHub({
      checkRunPages: [[{ name: REQUIRED_CHECK_NAME, appSlug: "github-actions", status: "completed", conclusion: "success", headSha: "9".repeat(40) }]],
    });
    await expect(client(fake).snapshot()).rejects.toThrow(/commit other than/);
  });
});

describe("GitHubClient as a poster", () => {
  test("one token serves snapshot, head check and post, on every request", async () => {
    const fake = fakeGitHub();
    const minter = countingMinter();
    const github = client(fake, minter);
    await github.snapshot();
    await github.currentHeadSha();
    await github.postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" });
    expect(minter.mints).toBe(1);
    expect(fake.calls.every((c) => c.headers.get("Authorization") === "Bearer ghs_fixture")).toBe(true);
    expect(fake.calls.every((c) => c.headers.get("X-GitHub-Api-Version") === "2022-11-28")).toBe(true);
  });

  test("no GitHub request follows a redirect", async () => {
    // A10.6, extended to github.ts: every request carries the installation token, so it fails
    // closed on a redirect rather than risking that header on a target this tool never chose. The read
    // of a linked issue is handed the redirect instead, because it has to tell a moved issue.
    const fake = fakeGitHub();
    await client(fake).snapshot();
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const { url, redirect } of fake.calls) expect([url.pathname, redirect]).toEqual([url.pathname, /\/issues\/\d+$/.test(url.pathname) ? "manual" : "error"]);
  });

  test("posts exactly commit_id, event and body", async () => {
    const fake = fakeGitHub();
    const posted = await client(fake).postReview({ botUserId: 1001, commitId: HEAD, event: "REQUEST_CHANGES", body: "the body" });
    expect(posted).toEqual({ id: 99, htmlUrl: "https://github.com/owner/name/pull/7#pullrequestreview-99" });
    const post = fake.calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(post.body!)).toEqual({ commit_id: HEAD, event: "REQUEST_CHANGES", body: "the body" });
  });

  test("a rejected post names the status and GitHub's message, never the token", async () => {
    const error = (await client(fakeGitHub({ postStatus: 422 })).postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" }).catch((e: Error) => e)) as Error;
    expect(error.message).toContain("422");
    expect(error.message).toContain("Can not approve your own pull request");
    expect(error.message).not.toContain("ghs_fixture");
  });

  test("currentHeadSha reads the head SHA", async () => {
    expect(await client(fakeGitHub()).currentHeadSha()).toBe(HEAD);
  });

  // R11-2: currentHeadSha() is called immediately before posting, which can be minutes after
  // snapshot() ran the model against a particular base. A head-only re-check let a pull request
  // retargeted to another base during that window post an APPROVE pinned to a commit whose diff
  // against its actual (new) base the model never saw.
  describe("R11-2: base retarget between snapshot and post", () => {
    test("refuses when base.ref changed since the snapshot", async () => {
      const fake = fakeGitHub({ pullThirdRead: pullWith({ base: { ...pullWith().base, ref: "release" } }) });
      const github = client(fake);
      await github.snapshot();
      await expect(github.currentHeadSha()).rejects.toBeInstanceOf(RefusalError);
    });

    test("refuses when base.sha changed since the snapshot (same base branch, force-pushed or fast-forwarded)", async () => {
      const fake = fakeGitHub({ pullThirdRead: pullWith({ base: { ...pullWith().base, sha: "4".repeat(40) } }) });
      const github = client(fake);
      await github.snapshot();
      await expect(github.currentHeadSha()).rejects.toMatchObject({ name: "RefusalError", code: "base-changed" });
    });

    test("refuses when changed_files disagrees at post time from what the snapshot saw", async () => {
      const fake = fakeGitHub({ pullThirdRead: pullWith({ changed_files: 5 }) });
      const github = client(fake);
      await github.snapshot();
      await expect(github.currentHeadSha()).rejects.toBeInstanceOf(RefusalError);
    });

    test("succeeds when nothing about the base changed since the snapshot", async () => {
      const fake = fakeGitHub();
      const github = client(fake);
      await github.snapshot();
      expect(await github.currentHeadSha()).toBe(HEAD);
    });
  });

  // #146: a repository made public meanwhile would get a review nothing scanned for it.
  describe("the repository's visibility between snapshot and post", () => {
    const postedInto = async (before: boolean, after: unknown) => {
      const fake = fakeGitHub({ repository: { private: before }, pullThirdRead: pullWith({ base: { ...pullWith().base, repo: { id: REPO_ID, private: after } } }) });
      const github = client(fake);
      await github.snapshot();
      return github.currentHeadSha();
    };

    test.each<[string, boolean, unknown]>([
      ["private, then public", true, false],
      ["public, then private", false, true],
      ["private, then not said", true, undefined],
      ["public, then not said", false, null],
    ])("%s refuses with its own code", async (_name, before, after) => {
      await expect(postedInto(before, after)).rejects.toMatchObject({ name: "RefusalError", code: "visibility-changed" });
    });

    test("a repository private at both reads passes", async () => expect(await postedInto(true, true)).toBe(HEAD));
  });

  // #146: isOpen is read once, at the start of the snapshot.
  describe("the pull request's state between snapshot and post", () => {
    const postedInto = async (before: string, after: string | undefined) => {
      const github = client(fakeGitHub({ pull: pullWith({ state: before }), pullThirdRead: pullWith({ state: after }) }));
      await github.snapshot();
      return github.currentHeadSha();
    };

    test.each<[string, string | undefined]>([["closed", "closed"], ["not said", undefined]])("open, then %s refuses with not-open", async (_name, after) => {
      await expect(postedInto("open", after)).rejects.toMatchObject({ name: "RefusalError", code: "not-open" });
    });

    // Whether a review may go to one is runReview()'s decision.
    test("closed at both reads passes", async () => expect(await postedInto("closed", "closed")).toBe(HEAD));
  });

  // A11.4: a 2xx with a missing or mismatched shape read as posted before this check.
  test("refuses a posted-review response missing an integer id or an html_url", async () => {
    const fake = fakeGitHub();
    // Override the reviews route to omit html_url.
    const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/name/pulls/7/reviews" && (init.method ?? "GET") === "POST") {
        return json({ id: 99 });
      }
      return fake.impl(input, init);
    }) as unknown as typeof fetch;
    await expect(client({ impl, calls: fake.calls }).postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" })).rejects.toThrow(/html_url/);
  });

  // R11-4: the test above omits only html_url, so deleting the integer-id check alone left every
  // test green. This one is valid except for id, so only the id check can catch it.
  test("refuses a posted-review response with a non-integer id even when html_url, commit_id and state are all valid", async () => {
    const fake = fakeGitHub();
    const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/name/pulls/7/reviews" && (init.method ?? "GET") === "POST") {
        return json({ id: "99", user: { id: 1001 }, html_url: "https://github.com/owner/name/pull/7#pullrequestreview-99", commit_id: HEAD, state: "APPROVED" });
      }
      return fake.impl(input, init);
    }) as unknown as typeof fetch;
    await expect(client({ impl, calls: fake.calls }).postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" })).rejects.toThrow(/integer id/);
  });

  // R11-3: GitHub already accepted the POST by the time any validation check can run, so a
  // validation failure means a review now exists that this run cannot fully describe -- the message
  // must let the operator find it rather than only saying something is wrong.
  test("a post-validation failure names the id and html_url when present, and says a review may already exist", async () => {
    const fake = fakeGitHub();
    const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/name/pulls/7/reviews" && (init.method ?? "GET") === "POST") {
        return json({ id: 12345, user: { id: 1001 }, html_url: "https://github.com/owner/name/pull/7#pullrequestreview-12345", commit_id: HEAD, state: "PENDING" });
      }
      return fake.impl(input, init);
    }) as unknown as typeof fetch;
    const error = (await client({ impl, calls: fake.calls })
      .postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" })
      .catch((e: Error) => e)) as Error;
    expect(error.message).toContain("12345");
    expect(error.message).toContain("pullrequestreview-12345");
    expect(error.message.toLowerCase()).toContain("already exist");
  });

  test("refuses a posted-review response whose state does not match the posted event", async () => {
    const fake = fakeGitHub();
    const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/name/pulls/7/reviews" && (init.method ?? "GET") === "POST") {
        return json({ id: 99, user: { id: 1001 }, html_url: "https://github.com/owner/name/pull/7#pullrequestreview-99", commit_id: HEAD, state: "PENDING" });
      }
      return fake.impl(input, init);
    }) as unknown as typeof fetch;
    await expect(client({ impl, calls: fake.calls }).postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" })).rejects.toThrow(/state/);
  });

  test("refuses a posted-review response naming a different commit than the one posted", async () => {
    const fake = fakeGitHub();
    const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/name/pulls/7/reviews" && (init.method ?? "GET") === "POST") {
        return json({ id: 99, user: { id: 1001 }, html_url: "https://github.com/owner/name/pull/7#pullrequestreview-99", commit_id: "9".repeat(40), state: "APPROVED" });
      }
      return fake.impl(input, init);
    }) as unknown as typeof fetch;
    await expect(client({ impl, calls: fake.calls }).postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" })).rejects.toThrow(/commit/);
  });

  // The review is there by then, so neither message may read as if nothing had been posted.
  test("a post that GitHub credits to another account says the review was posted and the configured id is wrong", async () => {
    const posted = client(fakeGitHub({ postedBy: 1002 })).postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" });
    const error = (await posted.catch((e: Error) => e)) as Error;
    expect(error).not.toBeInstanceOf(RefusalError);
    expect(error.message).toBe(
      "the review was posted, but by another account than the configured botUserId, so the bot user id in the hub config is wrong. Correct it and look at the pull request before running again (id=99, url=https://github.com/owner/name/pull/7#pullrequestreview-99)",
    );
  });

  test.each([["no user", {}], ["a null user", { user: null }], ["a user with no id", { user: { login: "reviewer[bot]" } }]])(
    "a posted-review response with %s is an error that says a review may already exist",
    async (_name, author) => {
      const fake = fakeGitHub();
      const impl = (async (input: string | URL | Request, init: RequestInit = {}) =>
        init.method === "POST" ? json({ id: 99, html_url: "https://example.test/review", commit_id: HEAD, state: "APPROVED", ...author }) : fake.impl(input, init)) as unknown as typeof fetch;
      const posted = client({ impl, calls: fake.calls }).postReview({ botUserId: 1001, commitId: HEAD, event: "APPROVE", body: "b" });
      await expect(posted).rejects.toThrow(/no author id.*may already exist/);
    },
  );

  test.each([
    ["owner/name/extra", 7],
    ["owner/name", 0],
    ["../name", 7],
  ] as const)("the constructor refuses repo %p pr %p", (repo, pr) => {
    expect(() => new GitHubClient({ repo, pr, minter: countingMinter(), policy: POLICY, harnessStandards: HARNESS, fetchImpl: fakeGitHub().impl })).toThrow();
  });

  // #318: the path goes into a contents-API URL fetched with the installation
  // token, and a dot-dot segment survives encodeURIComponent.
  test.each([
    ["missing", undefined],
    ["empty", ""],
    ["a dot-dot segment", ".github/workflows/../../x.yml"],
    ["a directory", ".github/workflows/"],
    ["outside .github/workflows", "ci/config.yml"],
  ])("the constructor refuses a workflow path that is %s", (_label, ciWorkflowPath) => {
    expect(() => client(fakeGitHub(), countingMinter(), { ...POLICY, ciWorkflowPath } as unknown as RepoPolicy)).toThrow("workflow path");
  });

  // #146: the same reasoning for the two document lists, which also reach a contents-API URL.
  test.each(
    (["livingDocs", "projectStandards"] as const).flatMap((field) =>
      ([["a dot-dot segment", "docs/../../../x"], ["an absolute path", "/README.md"], ["a directory", "docs/"], ["not a string", 7]] as const).map(
        ([label, path]) => [field, label, path] as const,
      ),
    ),
  )("the constructor refuses a %s path with %s", (field, _label, path) => {
    const policy = { ...POLICY, [field]: ["README.md", path] } as unknown as RepoPolicy;
    expect(() => client(fakeGitHub(), countingMinter(), policy)).toThrow(field);
  });
});

// #146: a head gets one App review, so the App's own has to be told from every other in the list.
describe("GitHubClient.appReviewExistsOnHead()", () => {
  const BOT = 1001;
  let nextId = 1;
  const review = (overrides: Record<string, unknown> = {}, user: Record<string, unknown> | null = {}) => ({
    id: nextId++,
    user: user === null ? null : { id: BOT, login: "reviewer[bot]", type: "Bot", ...user },
    state: "APPROVED",
    commit_id: HEAD,
    ...overrides,
  });
  const byOthers = (count: number) => Array.from({ length: count }, () => review({}, { id: 2002 }));
  const exists = (options: FakeOptions) => client(fakeGitHub(options)).appReviewExistsOnHead(BOT, HEAD);

  test("pages, and matches the bot by id and not by login", async () => {
    const namesakes = byOthers(100);
    expect(await exists({ reviews: namesakes })).toBe(false);
    expect(await exists({ reviews: [...namesakes, review({}, { login: "renamed[bot]" })] })).toBe(true);
  });

  test.each<[string, unknown]>([
    ["by another account", review({}, { id: 2002 })],
    ["by a person's account with the bot's id", review({}, { type: "User" })],
    ["on another commit", review({ commit_id: "9".repeat(40) })],
    ["on a commit GitHub no longer has", review({ commit_id: null })],
    ["by a deleted account", review({}, null)],
  ])("a review %s is not it", async (_name, other) => expect(await exists({ reviews: [other] })).toBe(false));

  test("no reviews at all", async () => expect(await exists({ reviews: [] })).toBe(false));

  // Dismissing one would otherwise buy another run of the model on the same commit, until one approves.
  test.each(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"])("one in the state %s counts", async (state) =>
    expect(await exists({ reviews: [review({ state })] })).toBe(true));

  test.each<[string, RegExp, FakeOptions]>([
    ["fails", /502/, { reviewsPage: () => json({ message: "x" }, 502) }],
    ["fails on a later page", /502/, { reviews: byOthers(100), reviewsPage: (page) => (page === 2 ? json({ message: "x" }, 502) : undefined) }],
    ["is not a list", /cannot read/, { reviewsPage: () => json({}) }],
    ["repeats an entry", /repeated/, { reviewsPage: () => json([{ ...review({}, { id: 2002 }), id: 7 }]) }],
    ["is longer than is read", /longer/, { reviews: byOthers(1000) }],
    ["has an entry with no author field", /cannot read/, { reviews: [review({ user: undefined })] }],
    ["has an author with no type", /cannot read/, { reviews: [review({}, { type: undefined })] }],
    ["has an entry with no commit field", /cannot read/, { reviews: [review({ commit_id: undefined })] }],
  ])("a listing that %s is an error, never an answer", async (_name, message, options) => {
    await expect(exists(options)).rejects.toThrow(message);
  });

  test.each([0, -1, 1.5, "1001", undefined])("a bot id of %p, which matches nothing, is an error", async (botUserId) => {
    await expect(client(fakeGitHub({ reviews: [review()] })).appReviewExistsOnHead(botUserId as number, HEAD)).rejects.toThrow("bot user id");
  });
});

describe("GitHubClient: the workflow read is the configured one (#318)", () => {
  const withCheckWorkflows = (...paths: unknown[]) =>
    ({ ...POLICY, requiredChecks: paths.map((workflowPath, i) => ({ name: `check-${i}`, appSlug: "github-actions", workflowPath })) }) as unknown as RepoPolicy;

  test("fetches the configured workflow path, not this repository's, and takes its text from the base SHA", async () => {
    const fake = fakeGitHub();
    const snap = await client(fake, countingMinter(), { ...POLICY, ciWorkflowPath: ".github/workflows/ci.yml" }).snapshot();
    expect(snap.workflowText).toBe("OTHER WORKFLOW");
    const workflowFetches = fake.calls.filter((c) => c.url.pathname.includes("/contents/.github/workflows/"));
    // The head read is the pin scan's.
    expect(workflowFetches.map((c) => [c.url.pathname, c.url.searchParams.get("ref")])).toEqual([
      ["/repos/owner/name/contents/.github/workflows/ci.yml", BASE],
      ["/repos/owner/name/contents/.github/workflows/ci.yml", HEAD],
    ]);
    expect(workflowFetches[0]!.url.searchParams.get("ref")).toBe(BASE);
  });

  test("with no extra workflow paths, extraWorkflowTexts is empty", async () => {
    const snap = await client(fakeGitHub()).snapshot();
    expect(snap.extraWorkflowTexts).toEqual({});
  });

  // #349: each per-check workflow is read at the base SHA too, and an absent one is null.
  test("reads each extra workflow path at the base SHA, null where absent", async () => {
    const fake = fakeGitHub();
    const snap = await client(fake, countingMinter(), withCheckWorkflows(".github/workflows/ci.yml", ".github/workflows/missing.yml")).snapshot();
    expect(snap.workflowText).toBe("jobs:\n");
    expect(snap.extraWorkflowTexts).toEqual({ ".github/workflows/ci.yml": "OTHER WORKFLOW", ".github/workflows/missing.yml": null });
    const extraFetches = fake.calls.filter((c) => c.url.pathname.includes("/contents/.github/workflows/") && !c.url.pathname.endsWith("/test.yml"));
    // The head reads are the pin scan's.
    expect(extraFetches.map((c) => c.url.searchParams.get("ref"))).toEqual([BASE, BASE, HEAD, HEAD]);
  });

  test.each([
    ["a dot-dot segment", ".github/workflows/../../x.yml"],
    ["outside .github/workflows", "ci/config.yml"],
    ["not a string", 7],
  ])("the constructor refuses an extra workflow path with %s", (_label, path) => {
    expect(() => client(fakeGitHub(), countingMinter(), withCheckWorkflows(path))).toThrow("workflow path");
  });
});
