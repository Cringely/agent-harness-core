// What the tests of the two review phases (#146) share: one pull request as runReview() sees it, the same
// pull request as GitHub answers for it, and the input a phase is handed. Not a test file.

import { chmodSync, cpSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expect } from "bun:test";
import { syntheticCiEvidence } from "../tools/pr-review/local-source";
import { CLAUDE_CLI_VERSION } from "../tools/pr-review/runner";
import { HARNESS_STANDARDS_PATHS } from "../tools/pr-review/standards";
import { REPO_ROOT } from "../tools/pr-review/tool-state";
import type { PrSnapshot, RepoPolicy } from "../tools/pr-review/types";
import { fakeListings, job, run } from "./pr-review-ci-fixtures";
import { EXAMPLE_POLICY, entry } from "./pr-review-policy-fixture";

export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const TOOL = "c".repeat(40);
export const OTHER = "d".repeat(40);
export const BOT_USER_ID = 1001;
export const POLICY: RepoPolicy = {
  ...EXAMPLE_POLICY,
  repo: "owner/example",
  ciWorkflowPath: ".github/workflows/ci.yml",
  requiredChecks: [{ name: "build", appSlug: "github-actions" }],
  powershellSuiteCoverage: false,
};
export const CLEAN_OUTPUT = { summary: "s", findings: [], observed_instructions: [] };
export const IDENTITY = { names: ["Fixture Person"], emails: ["fixture@example.test"], username: "fixtureuser", hostname: "fixturehost" };

export const snapshot = (overrides: Partial<PrSnapshot> = {}): PrSnapshot => ({
  repo: "owner/example",
  number: 5,
  title: "t",
  body: "b",
  baseSha: BASE,
  headSha: HEAD,
  isOpen: true,
  diff: "diff --git a/a.ts b/a.ts",
  changedFiles: ["a.ts"],
  changedFilesComplete: true,
  uncoveredDiffPaths: [],
  commitMessages: ["m"],
  headFiles: [],
  omittedFiles: [],
  linkedIssues: [],
  harnessStandards: [],
  projectStandards: [],
  livingDocs: [],
  missingLivingDocs: [],
  repoId: 1,
  isPublic: false,
  headRef: "feat/x",
  defaultBranch: "main",
  workflowText: "jobs:\n  build:\n    name: build\n",
  ciPinProblems: [],
  ci: syntheticCiEvidence("passed", POLICY, { repoId: 1, prNumber: 5, headSha: HEAD, headRef: "feat/x", defaultBranch: "main" }),
  ...overrides,
});

// Synthetic. The letters and digits make any eight in a row unlike anything else in the output.
export const TOKEN = "fixtureTOKEN_0123456789abcdefghij";

export function expectNoToken(text: string): void {
  for (let i = 0; i + 8 <= TOKEN.length; i++) expect(text).not.toContain(TOKEN.slice(i, i + 8));
}

export const childInput = (overrides: Record<string, unknown> = {}) => ({
  token: TOKEN,
  identity: { names: ["Fixture Person"], emails: [] },
  entry: entry(),
  botUserId: BOT_USER_ID,
  publicScan: null,
  ...overrides,
});

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const DIFF = "diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";

const REVIEW_STATES: Record<string, string> = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" };

export const review = (overrides: Record<string, unknown> = {}) => ({
  id: 800,
  user: { id: BOT_USER_ID, login: "reviewer[bot]", type: "Bot" },
  state: "APPROVED",
  commit_id: HEAD,
  ...overrides,
});

export type Answer = (path: string, method: string) => Response | undefined;

// What GitHub answers for one pull request, and what it then holds: a posted review joins the listing.
// `answer` replaces the answer to a request it returns one for.
export function fakeGitHub(answer: Answer = () => undefined, { isPrivate = false, conclusion = "success", reviews = [] as unknown[] } = {}) {
  const requests: Array<{ method: string; url: string; body: unknown; headers: Headers }> = [];
  const posts = () => requests.filter(({ method }) => method !== "GET");
  const pull = {
    state: "open",
    title: "T",
    body: "Closes #9",
    changed_files: 1,
    head: { sha: HEAD, ref: "feat/x", repo: { id: 1, full_name: "owner/example" } },
    base: { sha: BASE, ref: "main", repo: { id: 1, private: isPrivate } },
  };
  const listings = fakeListings({
    runs: [
      {
        id: 101,
        event: "pull_request",
        path: run().path,
        head_sha: HEAD,
        head_branch: "feat/x",
        head_repository: { id: 1 },
        created_at: run().createdAt,
        run_attempt: 1,
        status: "completed",
        pull_requests: [{ number: 5, base: { ref: "main" } }],
      },
    ],
    jobs: {
      101: [
        { id: job().id, run_id: 101, run_attempt: 1, check_run_url: "https://api.example.test/check-runs/301", name: "build", status: "completed", conclusion, runner_id: 7, steps: [{}] },
      ],
    },
    checkRuns: [{ id: 301, name: "build", app: { slug: "github-actions" }, status: "completed", conclusion, head_sha: HEAD }],
    pulls: [{ id: 50, number: 5, head: { ref: "feat/x", repo: { id: 1 } } }],
  });
  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    requests.push({ method, url: String(input), body: init.body, headers: new Headers(init.headers) });
    const path = url.pathname.replace("/repos/owner/example", "");
    const replaced = answer(path, method);
    if (replaced !== undefined) return replaced;
    if (path === "/pulls/5/reviews" && method === "POST") {
      const { event, commit_id } = JSON.parse(String(init.body));
      const posted = review({ id: 900 + reviews.length, state: REVIEW_STATES[event], commit_id, html_url: "https://example.test/review" });
      reviews.push(posted);
      return json(posted);
    }
    if (path === "/pulls/5/reviews") {
      const size = Number(url.searchParams.get("per_page") ?? "30");
      const page = Number(url.searchParams.get("page") ?? "1");
      return json(reviews.slice((page - 1) * size, page * size));
    }
    if (path === "") return json({ id: 1, full_name: "owner/example", private: isPrivate, default_branch: "main" });
    if (path === "/pulls/5") return json(pull);
    if (path.startsWith("/compare/")) return new Response(DIFF);
    if (path === "/pulls/5/files") return json([{ filename: "a.ts", status: "modified", additions: 1, deletions: 1 }]);
    if (path === "/pulls/5/commits") return json([{ commit: { message: "m" } }]);
    if (path === "/issues/9") return json({ title: "I", body: "b" });
    if (path === "/issues/9/comments") return json([]);
    if (path === "/contents/.github/workflows/ci.yml") return new Response("jobs:\n  build:\n    name: build\n");
    if (path.startsWith("/contents/")) return new Response("text");
    return json(await listings.get(`${url.pathname}${url.search}`));
  }) as unknown as typeof fetch;
  return { impl, requests, posts, pull };
}

// The reviewer copied into a clean repository of its own, so this checkout's state does not matter, with a
// fake claude first on PATH. launch() starts its cli.ts, or hub.ts, as a real process with nothing injected. Should a
// check a test expects not stop it, the proxy, a port nothing listens on, keeps it off the network.
export function copiedReviewer(freshDir: () => string, { email = "account@example.test", version = CLAUDE_CLI_VERSION } = {}) {
  const checkout = freshDir();
  for (const path of ["tools/pr-review", ...HARNESS_STANDARDS_PATHS]) cpSync(join(REPO_ROOT, path), join(checkout, path), { recursive: true });
  for (const args of [["init", "-q"], ["config", "user.name", "Fixture Person"], ["config", "user.email", "fixture@example.test"], ["add", "-A"], ["commit", "-q", "-m", "fixture"]]) {
    expect(Bun.spawnSync(["git", "-C", checkout, ...args]).exitCode).toBe(0);
  }

  const bin = freshDir();
  if (process.platform === "win32") writeFileSync(join(bin, "claude.cmd"), `@echo ${version} (Claude Code)\r\n`);
  else {
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "${version} (Claude Code)"\n`);
    chmodSync(join(bin, "claude"), 0o755);
  }
  const config = freshDir();
  writeFileSync(join(config, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email } }));

  const launch = (args: string[], stdin: string, program: "cli.ts" | "hub.ts" = "cli.ts") =>
    Bun.spawnSync([process.execPath, join(checkout, "tools", "pr-review", program), ...args], {
      cwd: freshDir(),
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        CLAUDE_CONFIG_DIR: config,
        // The operator's session may point git elsewhere, and the check of the checkout must not follow it.
        GIT_DIR: join(checkout, "missing.git"),
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "",
      },
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
  return { checkout, launch };
}
