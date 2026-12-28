// CI evidence for the pr-review tests: builders for the records check-binding.ts reads, a fake of the
// GitHub listings fetchCiEvidence reads, and the cases where the only success of a required check must
// not count. The captured cases run the raw answers GitHub gave (test/fixtures/pr-review-live, described
// in tools/pr-review/acceptance/live-captures.md) through fetchCiEvidence itself. Not a test file.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchCiEvidence } from "../tools/pr-review/github";
import { syntheticCiEvidence } from "../tools/pr-review/local-source";
import { checkWorkflowPath } from "../tools/pr-review/repo-policy";
import type { CheckRun, CiEvidence, JobRecord, RepoPolicy, RequiredCheck, WorkflowRunRecord } from "../tools/pr-review/types";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

export const BUILD: RequiredCheck = { name: "build", appSlug: "github-actions" };
export const CI_POLICY: RepoPolicy = {
  ...EXAMPLE_POLICY,
  repo: "owner/example",
  ciWorkflowPath: ".github/workflows/ci.yml",
  requiredChecks: [BUILD],
  powershellSuiteCoverage: false,
};

const HEAD_SHA = "a".repeat(40);

export const run = (overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord => ({
  id: 101,
  event: "pull_request",
  path: CI_POLICY.ciWorkflowPath,
  headSha: HEAD_SHA,
  headBranch: "feat/x",
  headRepositoryId: 2001,
  createdAt: "2026-12-25T01:00:00Z",
  runAttempt: 1,
  status: "completed",
  pullRequests: [{ number: 1, baseRef: "main" }],
  ...overrides,
});

export const job = (overrides: Partial<JobRecord> = {}): JobRecord => ({
  id: 201,
  runId: 101,
  runAttempt: 1,
  checkRunId: 301,
  name: "build",
  status: "completed",
  conclusion: "success",
  runnerId: 7,
  stepCount: 1,
  ...overrides,
});

export const checkRun = (overrides: Partial<CheckRun> = {}): CheckRun => ({
  id: 301,
  name: "build",
  appSlug: "github-actions",
  status: "completed",
  conclusion: "success",
  ...overrides,
});

export const evidence = (overrides: Partial<CiEvidence> = {}): CiEvidence => ({
  repoId: 2001,
  defaultBranch: "main",
  prNumber: 1,
  headSha: HEAD_SHA,
  headRef: "feat/x",
  runs: [run()],
  jobs: [job()],
  checkRuns: [checkRun()],
  otherPullsOnHeadRef: 0,
  baseRefChanged: false,
  ...overrides,
});

// Evidence in which each given Actions check run is a job that ran in this pull request's own run of its
// workflow. A check given more than once has one result per attempt, in the order given.
export const ciWith = (checkRuns: CheckRun[], policy: RepoPolicy): CiEvidence => {
  const ci = syntheticCiEvidence("passed", policy, { repoId: 1, prNumber: 1, headSha: HEAD_SHA, headRef: "feat/x", defaultBranch: "main" });
  const attempts = new Map<string, number>();
  const jobs = checkRuns
    .filter((check) => check.appSlug === "github-actions")
    .map((check) => {
      const required = policy.requiredChecks.find((r) => r.name === check.name && r.appSlug === check.appSlug);
      const path = required === undefined ? policy.ciWorkflowPath : checkWorkflowPath(policy, required);
      const runAttempt = (attempts.get(check.name) ?? 0) + 1;
      attempts.set(check.name, runAttempt);
      const { id, name, status, conclusion } = check;
      return job({ id, checkRunId: id, name, status, conclusion, runAttempt, runId: ci.runs.find((r) => r.path === path)!.id });
    });
  return { ...ci, jobs, checkRuns };
};

export const capture = (name: string): any => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pr-review-live", name), "utf8"));

// What GitHub holds, as raw records in its own field names.
export interface Listings {
  runs: any[];
  jobs: Record<string, any[]>;
  checkRuns: any[];
  pulls: any[];
  events: any[];
}

// Answers the way GitHub does: pages of per_page, counted from page, with total_count on the listings
// that carry one, and the head and head_sha filters applied to the decoded query. `answer` replaces the
// answer to a request it returns a value for.
export function fakeListings(listings: Partial<Listings>, answer: (listing: keyof Listings, page: number) => unknown = () => undefined) {
  const requests: string[] = [];
  const get = async (path: string): Promise<unknown> => {
    requests.push(path);
    const url = new URL(path, "https://api.example.test");
    const page = Number(url.searchParams.get("page") ?? "1");
    const size = Number(url.searchParams.get("per_page") ?? "30");
    const slice = (items: any[]) => items.slice((page - 1) * size, page * size);
    const reply = (listing: keyof Listings, key: string | null, items: any[]) =>
      answer(listing, page) ?? (key === null ? slice(items) : { total_count: items.length, [key]: slice(items) });
    const rest = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const jobsOf = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest)?.[1];
    if (rest === "/actions/runs") {
      return reply("runs", "workflow_runs", (listings.runs ?? []).filter((r) => r.head_sha === url.searchParams.get("head_sha")));
    }
    if (jobsOf !== undefined) return reply("jobs", "jobs", listings.jobs?.[jobsOf] ?? []);
    if (/^\/commits\/[0-9a-f]{40}\/check-runs$/.test(rest)) return reply("checkRuns", "check_runs", listings.checkRuns ?? []);
    if (rest === "/pulls") {
      const head = url.searchParams.get("head");
      return reply("pulls", null, (listings.pulls ?? []).filter((p) => head === null || head === `owner:${p.head.ref}`));
    }
    if (/^\/issues\/\d+\/events$/.test(rest)) return reply("events", null, listings.events ?? []);
    throw new Error(`the fake has no answer for ${rest}`);
  };
  return { get, requests };
}

export type FetchArgs = Parameters<typeof fetchCiEvidence>[1];

// fetchCiEvidence for the pull request a raw run was made for.
export const argsFor = (raw: any, pr: number, overrides: Partial<FetchArgs> = {}): FetchArgs => ({
  repo: "owner/example",
  pr,
  headSha: raw.head_sha,
  headRef: raw.head_branch,
  repoId: 2001,
  defaultBranch: "main",
  policy: CI_POLICY,
  ...overrides,
});

const C1 = capture("api-created-check-run.json");
const C2 = capture("second-pr-same-ref.json");

// C1 as GitHub held it after the forgery: one real job and one check run a workflow made through the API.
export const FORGED: Listings = {
  runs: C1.runs.workflow_runs,
  jobs: { [C1.runs.workflow_runs[0].id]: C1.jobs_after_forgery.jobs },
  checkRuns: C1.check_runs_filter_all.check_runs,
  pulls: [C1.pull],
  events: [],
};
export const FORGED_ARGS = argsFor(FORGED.runs[0], C1.pull.number);

const fetched = (listings: Partial<Listings>) => fetchCiEvidence(fakeListings({ ...FORGED, ...listings }).get, FORGED_ARGS);

// A passing job and check run on the evidence's one run, so only what the evidence says about the run or
// the pull request can keep the check from binding. fetchCiEvidence reads no jobs for an unbound run.
const withPassingJob = (ci: CiEvidence): CiEvidence => ({ ...ci, jobs: [job({ runId: ci.runs[0]!.id })], checkRuns: [checkRun()] });

const secondRun = (answer: { workflow_runs: any[] }) => [answer.workflow_runs.find((r) => r.id === C2.runs_while_second_open.workflow_runs[0].id)];
const retargeted = (created_at: string) => fetched({ events: [{ id: 1, event: "base_ref_changed", created_at }] });

const real = C1.jobs_before_forgery.jobs[0];
const withoutReal = (items: any[]) => items.filter((item) => item.id !== real.id);

export const ONLY_SUCCESS_CASES: Array<[name: string, ci: CiEvidence]> = [
  ["a same-named run from a side-branch workflow", evidence({ runs: [run({ path: ".github/workflows/side.yml" })] })],
  [
    "an API-created success listed as a job of the bound run",
    await fetched({ jobs: { [FORGED.runs[0].id]: withoutReal(C1.jobs_after_forgery.jobs) }, checkRuns: withoutReal(FORGED.checkRuns) }),
  ],
  ["a push run on the head branch", evidence({ runs: [run({ event: "push" })] })],
  [
    "a run from a second pull request on the same head ref, still open",
    withPassingJob(await fetched({ runs: secondRun(C2.runs_while_second_open), pulls: [C2.second_pull, C2.first_pull] })),
  ],
  [
    "a run from a second pull request on the same head ref, since closed",
    withPassingJob(await fetched({ runs: secondRun(C2.runs_after_second_closed), pulls: C2.pulls_by_head_after_second_closed })),
  ],
  ["a run created before this pull request was retargeted", withPassingJob(await retargeted("2026-12-25T02:00:00Z"))],
  ["a run created after this pull request was retargeted", withPassingJob(await retargeted("2026-12-25T01:00:00Z"))],
  ["a run whose head repository is a fork", evidence({ runs: [run({ headRepositoryId: 2002 })] })],
];
