// Tests for tools/pr-review/check-binding.ts and for fetchCiEvidence (tools/pr-review/github.ts), which
// reads what it decides from. The property: a required check counts only through a job of a workflow run
// that is this pull request's own CI, a success only when that job ran, and nothing GitHub leaves out,
// repeats or changes halfway through a listing makes a check count. Every result that counts has to be a
// success, and only a later success excuses a cancelled one or a run that gave no result.

import { describe, expect, test } from "bun:test";
import { bindRequiredChecks, boundCheckRuns, boundRunIds, combineRequiredCheck, type BoundCheck } from "../tools/pr-review/check-binding";
import { fetchCiEvidence } from "../tools/pr-review/github";
import { syntheticCiEvidence } from "../tools/pr-review/local-source";
import { CODE_SCANNING_APP_SLUG, type CiEvidence, type RepoPolicy, type RequiredCheck, type WorkflowRunRecord } from "../tools/pr-review/types";
import {
  BUILD,
  CI_POLICY,
  FORGED,
  FORGED_ARGS,
  ONLY_SUCCESS_CASES,
  argsFor,
  capture,
  checkRun,
  evidence,
  fakeListings,
  job,
  run,
  type FetchArgs,
  type Listings,
} from "./pr-review-ci-fixtures";

const policy = CI_POLICY;
const DOCS_PATH = ".github/workflows/docs.yml";
const DOCS: RequiredCheck = { name: "docs", appSlug: "github-actions", workflowPath: DOCS_PATH };
const CODEQL: RequiredCheck = { name: "CodeQL", appSlug: CODE_SCANNING_APP_SLUG };
const ALL_THREE: RepoPolicy = { ...policy, requiredChecks: [BUILD, DOCS, CODEQL] };

const fetchWith = (listings: Partial<Listings>, args: Partial<FetchArgs> = {}, answer?: Parameters<typeof fakeListings>[1]) => {
  const fake = fakeListings({ ...FORGED, ...listings }, answer);
  return { fake, evidence: fetchCiEvidence(fake.get, { ...FORGED_ARGS, ...args }) };
};
const realRun = FORGED.runs[0];
const realJob = FORGED.jobs[realRun.id]![0];
const forgedJob = FORGED.jobs[realRun.id]![1];

describe("boundCheckRuns()", () => {
  test("one bound run, its job and the matching check run bind", () => {
    expect(boundCheckRuns(evidence(), policy, BUILD)).toEqual([{ check: checkRun(), job: job(), run: run() }]);
  });

  test.each(ONLY_SUCCESS_CASES)("no check run binds when the only success is %s", (_name, ci) => {
    expect(ci.checkRuns.some((check) => check.conclusion === "success")).toBe(true);
    expect(boundCheckRuns(ci, policy, BUILD)).toEqual([]);
  });

  test("the captured cases of a shared head ref and a retarget are held back by that fact alone", () => {
    const held = ONLY_SUCCESS_CASES.filter(([, ci]) => ci.otherPullsOnHeadRef > 0 || ci.baseRefChanged);
    expect(held).toHaveLength(4);
    for (const [, ci] of held) expect(boundCheckRuns({ ...ci, otherPullsOnHeadRef: 0, baseRefChanged: false }, policy, BUILD)).toHaveLength(1);
  });

  test.each([
    ["another head commit", { headSha: "b".repeat(40) }],
    ["another head branch", { headBranch: "feat/y" }],
    ["no head repository", { headRepositoryId: null }],
    ["no pull request listed", { pullRequests: [] }],
    ["only another pull request listed", { pullRequests: [{ number: 2, baseRef: "main" }] }],
    ["this pull request listed against another base", { pullRequests: [{ number: 1, baseRef: "release" }] }],
    ["the number and the base on two different entries", { pullRequests: [{ number: 1, baseRef: "release" }, { number: 2, baseRef: "main" }] }],
    ["a pull_request_target run", { event: "pull_request_target" }],
  ])("a run with %s binds nothing", (_label, overrides) => {
    const ci = evidence({ runs: [run(overrides)] });
    expect(boundCheckRuns(ci, policy, BUILD)).toEqual([]);
    expect(boundRunIds(ci, policy.ciWorkflowPath).ids.size).toBe(0);
  });

  test("a check run that is a job of no bound run does not bind", () => {
    expect(boundCheckRuns(evidence({ jobs: [job({ checkRunId: 999 })] }), policy, BUILD)).toEqual([]);
    expect(boundCheckRuns(evidence({ jobs: [job({ runId: 999 })] }), policy, BUILD)).toEqual([]);
  });

  test("another check's name or another app's run does not bind", () => {
    expect(boundCheckRuns(evidence({ checkRuns: [checkRun({ name: "lint" })] }), policy, BUILD)).toEqual([]);
    expect(boundCheckRuns(evidence({ checkRuns: [checkRun({ appSlug: "other-app" })] }), policy, BUILD)).toEqual([]);
  });

  test.each([{ runnerId: null }, { runnerId: 0 }, { stepCount: 0 }])("a success whose job has %o does not bind", (gap) => {
    expect(boundCheckRuns(evidence({ jobs: [job(gap)] }), policy, BUILD)).toEqual([]);
  });

  test("a success on either record beside the other still in progress needs a runner too", () => {
    const running = { status: "in_progress", conclusion: null };
    expect(boundCheckRuns(evidence({ jobs: [job({ ...running, runnerId: null })] }), policy, BUILD)).toEqual([]);
    expect(boundCheckRuns(evidence({ jobs: [job({ runnerId: null })], checkRuns: [checkRun(running)] }), policy, BUILD)).toEqual([]);
    expect(boundCheckRuns(evidence({ jobs: [job(running)] }), policy, BUILD)).toHaveLength(1);
  });

  test.each(["cancelled", "skipped", "failure", null])("conclusion %p binds without a runner or steps", (conclusion) => {
    const ci = evidence({ jobs: [job({ conclusion, runnerId: null, stepCount: 0 })], checkRuns: [checkRun({ conclusion })] });
    expect(boundCheckRuns(ci, policy, BUILD)).toHaveLength(1);
  });

  test("every bound run of a check is returned, each with its own job", () => {
    const ci = evidence({
      runs: [run(), run({ id: 102 })],
      jobs: [job(), job({ id: 202, runId: 102, checkRunId: 302, conclusion: "failure" })],
      checkRuns: [checkRun(), checkRun({ id: 302, conclusion: "failure" })],
    });
    expect(boundCheckRuns(ci, policy, BUILD).map((bound) => [bound.run?.id, bound.job?.id, bound.check.id])).toEqual([[101, 201, 301], [102, 202, 302]]);
  });
});

describe("a check that names its own workflow", () => {
  const passing = (name: string, path: string) => evidence({ runs: [run({ path })], jobs: [job({ name })], checkRuns: [checkRun({ name })] });

  test("binds to a run of that workflow, never to the main workflow's", () => {
    expect(boundCheckRuns(passing("docs", DOCS_PATH), ALL_THREE, DOCS)).toHaveLength(1);
    expect(boundCheckRuns(passing("docs", policy.ciWorkflowPath), ALL_THREE, DOCS)).toEqual([]);
  });

  test("leaves a check that names none bound to the main workflow, never to the other", () => {
    expect(boundCheckRuns(passing("build", policy.ciWorkflowPath), ALL_THREE, BUILD)).toHaveLength(1);
    expect(boundCheckRuns(passing("build", DOCS_PATH), ALL_THREE, BUILD)).toEqual([]);
  });

  test("has its jobs fetched, and a workflow the policy does not name does not", async () => {
    const other = (id: number, path: string) => ({ ...realRun, id, path });
    const { fake, evidence: ci } = fetchWith(
      { runs: [realRun, other(8, DOCS_PATH), other(9, ".github/workflows/side.yml")], jobs: { ...FORGED.jobs, 8: [{ ...realJob, id: 80, run_id: 8 }], 9: [] } },
      { policy: ALL_THREE },
    );
    expect((await ci).jobs.map((j) => j.runId)).toEqual([realRun.id, realRun.id, 8]);
    expect(fake.requests.some((path) => path.includes("/runs/9/"))).toBe(false);
  });
});

// The only check that counts without a job. Any other app's check must never reach that route.
describe("a code-scanning check", () => {
  const scan = checkRun({ name: "CodeQL", appSlug: CODE_SCANNING_APP_SLUG });

  test("binds on its name and app, with no job and no run", () => {
    expect(boundCheckRuns(evidence({ jobs: [], checkRuns: [scan] }), ALL_THREE, CODEQL)).toEqual([{ check: scan, job: null, run: null }]);
  });

  test("a github-actions check never binds without a job, whatever it is named", () => {
    for (const required of [BUILD, { ...BUILD, name: "CodeQL" }]) {
      expect(boundCheckRuns(evidence({ jobs: [], checkRuns: [checkRun({ name: required.name })] }), ALL_THREE, required)).toEqual([]);
    }
  });

  test("neither app's run satisfies the other's check", () => {
    const asScan = evidence({ checkRuns: [checkRun({ appSlug: CODE_SCANNING_APP_SLUG })] });
    expect(boundCheckRuns(asScan, ALL_THREE, BUILD)).toEqual([]);
    const asActions = evidence({ jobs: [job({ name: "CodeQL" })], checkRuns: [checkRun({ name: "CodeQL" })] });
    expect(boundCheckRuns(asActions, ALL_THREE, CODEQL)).toEqual([]);
  });
});

describe("boundRunIds()", () => {
  test("gives a reason exactly when nothing binds", () => {
    expect(boundRunIds(evidence(), policy.ciWorkflowPath)).toEqual({ ids: new Set([101]), reason: null });
    const reasons = [{ otherPullsOnHeadRef: 1 }, { baseRefChanged: true }, { runs: [] }].map(
      (overrides) => boundRunIds(evidence(overrides as Partial<CiEvidence>), policy.ciWorkflowPath).reason,
    );
    expect(new Set(reasons).size).toBe(3);
    for (const reason of reasons) expect(reason).toEqual(expect.any(String));
  });
});

const T1 = "2026-12-25T01:00:00Z";
const T2 = "2026-12-25T02:00:00Z";
const T3 = "2026-12-25T03:00:00Z";

const bound = (conclusion: string | null, of: WorkflowRunRecord = run(), runAttempt = 1): BoundCheck => {
  const status = conclusion === null ? "in_progress" : "completed";
  return { check: checkRun({ status, conclusion }), job: job({ status, conclusion, runId: of.id, runAttempt }), run: of };
};
const ok = (of?: WorkflowRunRecord, runAttempt?: number) => bound("success", of, runAttempt);
const cancelled = (of?: WorkflowRunRecord, runAttempt?: number) => bound("cancelled", of, runAttempt);
const combine = (results: readonly BoundCheck[]) => combineRequiredCheck(results, BUILD);
const early = run({ id: 1, createdAt: T1 });
const late = run({ id: 2, createdAt: T2 });

describe("combineRequiredCheck()", () => {
  test("one success passes with no reason, and nothing at all is incomplete", () => {
    expect(combine([ok()])).toEqual({ state: "passed", reason: null });
    expect(combine([]).state).toBe("incomplete");
  });

  test.each(["failure", "timed_out"])("a passing bound run beside one that concluded %s fails the check, whichever is newer", (conclusion) => {
    expect(combine([ok(early), bound(conclusion, late)]).state).toBe("failed");
    expect(combine([bound(conclusion, early), ok(late)]).state).toBe("failed");
  });

  test("a failure decides over an incomplete result", () => {
    expect(combine([bound(null, early), bound("failure", late)]).state).toBe("failed");
  });

  test("the newest real run cancelled beside an older bound success withholds", () => {
    expect(combine([ok(early), cancelled(late)]).state).toBe("incomplete");
  });

  test("the concurrency pair, older cancelled and newer green, passes", () => {
    expect(combine([cancelled(early), ok(late)])).toEqual({ state: "passed", reason: null });
  });

  test("the order the results are listed in changes nothing", () => {
    expect(combine([ok(late), cancelled(early)]).state).toBe("passed");
    expect(combine([cancelled(late), ok(early)]).state).toBe("incomplete");
  });

  test("a success between two cancelled runs excuses only the older one", () => {
    const last = run({ id: 3, createdAt: T3 });
    expect(combine([cancelled(early), ok(late), cancelled(last)]).state).toBe("incomplete");
    expect(combine([cancelled(early), cancelled(late), ok(last)]).state).toBe("passed");
  });

  test("a cancelled job re-run to green in attempt 2 of the same run passes", () => {
    expect(combine([cancelled(early, 1), ok(early, 2)]).state).toBe("passed");
  });

  test("a success from an earlier attempt never excuses a later attempt's cancel", () => {
    expect(combine([ok(early, 1), cancelled(early, 2)]).state).toBe("incomplete");
  });

  test("a higher attempt number in an earlier run excuses nothing", () => {
    expect(combine([ok(early, 5), cancelled(late, 1)]).state).toBe("incomplete");
  });

  test("equal createdAt is not later", () => {
    expect(combine([cancelled(early), ok({ ...late, createdAt: T1 })]).state).toBe("incomplete");
  });

  test("creation times are compared as times, not as text", () => {
    // 03:30 at +02:00 is 01:30 UTC: later than T1 and earlier than T2, though it sorts after both.
    const offset = run({ id: 3, createdAt: "2026-12-25T03:30:00+02:00" });
    expect(combine([cancelled(late), ok(offset)]).state).toBe("incomplete");
    expect(combine([cancelled(early), ok(offset)]).state).toBe("passed");
  });

  test.each(["", "soon", "~", "2026-13-45T99:00:00Z"])("a creation time that does not parse, %p, is not later on either side", (createdAt) => {
    expect(combine([cancelled(early), ok({ ...late, createdAt })]).state).toBe("incomplete");
    expect(combine([cancelled({ ...early, createdAt }), ok(late)]).state).toBe("incomplete");
  });

  test.each(["skipped", "neutral", "action_required", "stale", "startup_failure", "SUCCESS", null])("conclusion %p withholds, and a later success does not excuse it", (conclusion) => {
    expect(combine([bound(conclusion)]).state).toBe("incomplete");
    expect(combine([bound(conclusion, early), ok(late)]).state).toBe("incomplete");
    expect(combine([bound(conclusion, early, 1), ok(early, 2)]).state).toBe("incomplete");
  });

  describe("two results in the same attempt of the same run", () => {
    test("that both succeeded pass", () => expect(combine([ok(), ok()]).state).toBe("passed"));
    test("a failure and a success fail", () => expect(combine([ok(), bound("failure")]).state).toBe("failed"));
    test("a cancel and a success withhold, because neither is later", () => {
      expect(combine([ok(), cancelled()]).state).toBe("incomplete");
      expect(combine([cancelled(), ok()]).state).toBe("incomplete");
    });
  });

  describe("a check run and its job that disagree", () => {
    const pair = (check: string | null, jobSays: string | null, of = early): BoundCheck => {
      const from = bound(jobSays, of);
      return { ...bound(check, of), job: from.job!, run: of };
    };
    test("a failure on either one fails", () => {
      expect(combine([pair("success", "failure")]).state).toBe("failed");
      expect(combine([pair("failure", null)]).state).toBe("failed");
    });
    test("a success on only one is not a pass, and excuses nothing", () => {
      expect(combine([pair("success", null)]).state).toBe("incomplete");
      expect(combine([pair(null, "success")]).state).toBe("incomplete");
      expect(combine([cancelled(early), pair("success", "cancelled", late)]).state).toBe("incomplete");
    });
    test("a cancel on only one is not excused by a later success", () => {
      expect(combine([pair("cancelled", null), ok(late)]).state).toBe("incomplete");
      expect(combine([pair("cancelled", "cancelled"), ok(late)]).state).toBe("passed");
    });
  });

  test("a success that is not completed does not pass", () => {
    const unfinished = { status: "in_progress", conclusion: "success" };
    expect(combine([{ check: checkRun(unfinished), job: job(unfinished), run: run() }]).state).toBe("incomplete");
  });

  // It has no run or attempt, so nothing shows which result is later.
  describe("a code-scanning check", () => {
    const scan = (conclusion: string | null): BoundCheck => ({ check: checkRun({ conclusion, status: conclusion === null ? "in_progress" : "completed" }), job: null, run: null });
    test("passes on a success and fails on a failure", () => {
      expect(combine([scan("success")]).state).toBe("passed");
      expect(combine([scan("success"), scan("failure")]).state).toBe("failed");
      expect(combine([scan(null)]).state).toBe("incomplete");
    });
    test("a cancel is never excused", () => {
      expect(combine([scan("cancelled"), scan("success")]).state).toBe("incomplete");
      expect(combine([scan("cancelled"), ok(late)]).state).toBe("incomplete");
      expect(combine([cancelled(early), scan("success")]).state).toBe("incomplete");
    });
  });
});

// One required check over several runs, given as what each run holds for it: a list of results, empty
// when the run has no job for the check.
type Result = { conclusion: string | null; attempt?: number; ran?: boolean };
const history = (entries: Array<{ run: WorkflowRunRecord; results: Result[] }>, name = "build"): CiEvidence => {
  const results = entries.flatMap((entry) => entry.results.map((result) => ({ ...result, runId: entry.run.id })));
  const status = (conclusion: string | null) => (conclusion === null ? "queued" : "completed");
  return evidence({
    runs: entries.map((entry) => entry.run),
    jobs: results.map(({ conclusion, attempt = 1, ran = true, runId }, i) =>
      job({ id: 200 + i, checkRunId: 300 + i, name, runId, runAttempt: attempt, status: status(conclusion), conclusion, ...(ran ? {} : { runnerId: null, stepCount: 0 }) }),
    ),
    checkRuns: results.map(({ conclusion }, i) => checkRun({ id: 300 + i, name, status: status(conclusion), conclusion })),
  });
};
const PASSED = { failed: [], incomplete: [] };
const WITHHELD = { failed: [], incomplete: [expect.stringContaining('"build"')] };
const FAILED = { failed: [expect.stringContaining('"build"')], incomplete: [] };
const green: Result = { conclusion: "success" };
const cancel: Result = { conclusion: "cancelled" };
const forged: Result = { conclusion: "success", ran: false };

describe("bindRequiredChecks()", () => {
  const bind = (ci: CiEvidence) => bindRequiredChecks(ci, policy);

  test("one green run passes", () => expect(bind(evidence())).toEqual(PASSED));

  test.each(ONLY_SUCCESS_CASES)("the check is incomplete when the only success is %s", (_name, ci) => expect(bind(ci)).toEqual(WITHHELD));

  test("a real failure beside a forged success fails the check", async () => {
    const c1 = capture("api-created-check-run-failing-build.json");
    const raw = c1.run_after;
    const listings: Listings = {
      runs: [raw],
      jobs: { [raw.id]: c1.jobs_after_forgery.jobs },
      checkRuns: c1.check_runs_filter_all.check_runs,
      pulls: [raw.pull_requests[0]],
      events: [],
    };
    expect(bind(await fetchCiEvidence(fakeListings(listings).get, argsFor(raw, 11)))).toEqual(FAILED);
  });

  test.each([
    ["a later attempt of the same run", (success: Result) => [{ run: early, results: [cancel, { ...success, attempt: 2 }] }]],
    ["a later bound run", (success: Result) => [{ run: early, results: [cancel] }, { run: late, results: [success] }]],
  ])("cancel then forge: a forged success in %s excuses nothing, and a real one there does", (_where, entries) => {
    expect(bind(history(entries(forged)))).toEqual(WITHHELD);
    expect(bind(history(entries(green)))).toEqual(PASSED);
  });

  test.each([
    ["a side-branch workflow's run", { path: ".github/workflows/side.yml" }],
    ["a push run", { event: "push" }],
    ["a fork's run", { headRepositoryId: 2002 }],
  ])("a later success in %s excuses nothing", (_label, unbound) => {
    expect(bind(history([{ run: early, results: [cancel] }, { run: { ...late, ...unbound }, results: [green] }]))).toEqual(WITHHELD);
  });

  test("an older success beside a newer job cancelled before it got a runner withholds", () => {
    expect(bind(history([{ run: early, results: [green] }, { run: late, results: [{ ...cancel, ran: false }] }]))).toEqual(WITHHELD);
  });

  describe("a run of the check's workflow that holds no result for it", () => {
    test("withholds an older pass", () => {
      expect(bind(history([{ run: early, results: [green] }, { run: late, results: [] }]))).toEqual(WITHHELD);
    });

    test("is excused by a later green run", () => {
      expect(bind(history([{ run: early, results: [] }, { run: late, results: [green] }]))).toEqual(PASSED);
    });

    test("is not excused by a run created at the same time, or by a later forged success", () => {
      expect(bind(history([{ run: early, results: [] }, { run: { ...late, createdAt: T1 }, results: [green] }]))).toEqual(WITHHELD);
      expect(bind(history([{ run: early, results: [] }, { run: late, results: [forged] }]))).toEqual(WITHHELD);
    });

    test("a forged success in it does not count as its result", () => {
      expect(bind(history([{ run: early, results: [green] }, { run: late, results: [forged] }]))).toEqual(WITHHELD);
    });

    test("another check's job in it does not count as its result", () => {
      const ci = history([{ run: early, results: [green] }, { run: late, results: [] }]);
      const lint = { jobs: [...ci.jobs, job({ id: 900, runId: 2, checkRunId: 901, name: "lint" })], checkRuns: [...ci.checkRuns, checkRun({ id: 901, name: "lint" })] };
      expect(bind({ ...ci, ...lint })).toEqual(WITHHELD);
    });

    test("does not hide a failure in another run", () => {
      expect(bind(history([{ run: early, results: [{ conclusion: "failure" }] }, { run: late, results: [] }]))).toEqual(FAILED);
    });

    test("does nothing when the run does not bind", () => {
      expect(bind(history([{ run: early, results: [green] }, { run: { ...late, event: "push" }, results: [] }]))).toEqual(PASSED);
    });
  });

  // A re-run keeps its run's id and goes back to an unfinished status, while the pass of the attempt
  // before it is still listed.
  describe("a bound run that has not completed", () => {
    test.each(["queued", "in_progress", "waiting", "pending", "requested", ""])("with status %p withholds an older pass", (status) => {
      expect(bind(history([{ run: { ...early, status, runAttempt: 2 }, results: [green] }]))).toEqual(WITHHELD);
      expect(bind(history([{ run: early, results: [green] }, { run: { ...late, status }, results: [green] }]))).toEqual(WITHHELD);
    });

    test("is not excused by a later green run", () => {
      expect(bind(history([{ run: { ...early, status: "queued" }, results: [cancel] }, { run: late, results: [green] }]))).toEqual(WITHHELD);
    });

    test("does not hide a failure", () => {
      expect(bind(history([{ run: { ...early, status: "in_progress" }, results: [{ conclusion: "failure" }] }]))).toEqual(FAILED);
    });

    test("does nothing when the run does not bind", () => {
      expect(bind(history([{ run: early, results: [green] }, { run: { ...late, status: "queued", event: "push" }, results: [] }]))).toEqual(PASSED);
    });

    // Accepted: nothing recorded shows how GitHub lists an attempt canceled before its jobs existed.
    test("a completed later attempt with no result leaves the earlier attempt's pass standing", () => {
      expect(bind(history([{ run: { ...early, runAttempt: 2 }, results: [green] }]))).toEqual(PASSED);
    });
  });

  describe("with several required checks", () => {
    const scan = checkRun({ id: 390, name: "CodeQL", appSlug: CODE_SCANNING_APP_SLUG });
    const docsRun = run({ id: 3, path: DOCS_PATH, createdAt: T3 });
    const all = (docsResults: Result[], scanned = scan): CiEvidence => {
      const build = history([{ run: early, results: [green] }]);
      const docs = history([{ run: docsRun, results: docsResults }], "docs");
      const shifted = {
        jobs: docs.jobs.map((j) => ({ ...j, id: j.id + 50, checkRunId: j.checkRunId + 50 })),
        checkRuns: docs.checkRuns.map((c) => ({ ...c, id: c.id + 50 })),
      };
      return evidence({ runs: [...build.runs, ...docs.runs], jobs: [...build.jobs, ...shifted.jobs], checkRuns: [...build.checkRuns, ...shifted.checkRuns, scanned] });
    };
    const bindAll = (ci: CiEvidence) => bindRequiredChecks(ci, ALL_THREE);

    test("all green passes, code scanning included though it has no run", () => expect(bindAll(all([green]))).toEqual(PASSED));

    test("each check answers for its own workflow's runs alone, and is named in its own reason", () => {
      // The empty run is of the docs workflow, so it says nothing about build.
      expect(bindAll(all([]))).toEqual({ failed: [], incomplete: [expect.stringContaining('"docs"')] });
      expect(bindAll(all([{ conclusion: "failure" }], { ...scan, conclusion: "cancelled" }))).toEqual({
        failed: [expect.stringContaining('"docs"')],
        incomplete: [expect.stringContaining('"CodeQL"')],
      });
    });

    test("an unfinished run withholds the checks of its own workflow alone", () => {
      const ci = all([green]);
      const runs = ci.runs.map((r) => (r.path === DOCS_PATH ? { ...r, status: "queued" } : r));
      expect(bindAll({ ...ci, runs })).toEqual({ failed: [], incomplete: [expect.stringContaining('"docs"')] });
    });

    test("with no evidence every check is incomplete", () => {
      expect(bindAll(evidence({ runs: [], jobs: [], checkRuns: [] })).incomplete).toHaveLength(3);
    });
  });

  test("when nothing binds, the reason says why", () => {
    expect(bind(evidence({ baseRefChanged: true })).incomplete.join()).toContain("base branch was changed");
    expect(bind(evidence({ otherPullsOnHeadRef: 1 })).incomplete.join()).toContain("same head branch");
  });

  test("no reason carries a run, job or check run id", () => {
    const at = (id: number, createdAt: string) => run({ id, createdAt });
    const cases = [
      ...ONLY_SUCCESS_CASES.map(([, ci]) => ci),
      history([{ run: at(987654, T1), results: [{ conclusion: "failure" }] }]),
      history([{ run: at(987654, T1), results: [green] }, { run: at(987655, T2), results: [cancel] }]),
      history([{ run: at(987654, T1), results: [green] }, { run: at(987655, T2), results: [] }]),
      history([{ run: at(987654, T1), results: [{ conclusion: null }] }]),
      history([{ run: { ...at(987654, T1), status: "queued" }, results: [green] }]),
    ];
    for (const { failed, incomplete } of cases.map(bind)) {
      expect([...failed, ...incomplete]).toHaveLength(1);
      expect([...failed, ...incomplete].join()).not.toMatch(/[0-9]/);
    }
  });
});

describe("syntheticCiEvidence()", () => {
  const ids = { repoId: 0, prNumber: 0, headSha: "a".repeat(40), headRef: "HEAD", defaultBranch: "HEAD~1" };

  test("the passing state binds every required check, one with its own workflow and a code-scanning one included", () => {
    const ci = syntheticCiEvidence("passed", ALL_THREE, ids);
    for (const required of ALL_THREE.requiredChecks) {
      expect(boundCheckRuns(ci, ALL_THREE, required).map((bound) => bound.check.conclusion)).toEqual(["success"]);
    }
    expect(ci.jobs.map((j) => j.name)).toEqual(["build", "docs"]);
  });

  test.each(["passed", "failed", "incomplete"] as const)("the %s state reads as itself", (state) => {
    const { failed, incomplete } = bindRequiredChecks(syntheticCiEvidence(state, ALL_THREE, ids), ALL_THREE);
    expect([failed.length, incomplete.length]).toEqual([state === "failed" ? 1 : 0, state === "incomplete" ? 1 : 0]);
  });

  test.each([["failed", "failure"], ["incomplete", null]] as const)("the %s state binds its first check as %p", (state, conclusion) => {
    const ci = syntheticCiEvidence(state, ALL_THREE, ids);
    expect(boundCheckRuns(ci, ALL_THREE, BUILD).map((bound) => bound.check.conclusion)).toEqual([conclusion]);
    expect(boundCheckRuns(ci, ALL_THREE, DOCS).map((bound) => bound.check.conclusion)).toEqual(["success"]);
  });
});

describe("fetchCiEvidence() on what GitHub returned", () => {
  test("C1: the forged job arrives with no runner and no steps, the real one with both, and only the real one binds", async () => {
    const ci = await fetchWith({}).evidence;
    expect(ci.jobs.map((j) => [j.id, j.runnerId, j.stepCount])).toEqual([[realJob.id, 1000011835, 5], [forgedJob.id, null, 0]]);
    expect(ci.checkRuns.map((check) => check.conclusion)).toEqual(["success", "success"]);
    expect(boundCheckRuns(ci, policy, BUILD).map((bound) => bound.check.id)).toEqual([realJob.id]);
  });

  test("C1, a failing build: the real failure binds and the forged success beside it does not", async () => {
    const c1 = capture("api-created-check-run-failing-build.json");
    const raw = c1.run_after;
    const listings: Listings = {
      runs: [raw],
      jobs: { [raw.id]: c1.jobs_after_forgery.jobs },
      checkRuns: c1.check_runs_filter_all.check_runs,
      pulls: [raw.pull_requests[0]],
      events: [],
    };
    const ci = await fetchCiEvidence(fakeListings(listings).get, argsFor(raw, 11));
    expect(ci.jobs.map((j) => [j.conclusion, j.runnerId, j.stepCount])).toEqual([["failure", 1000011861, 5], ["success", null, 0]]);
    expect(boundCheckRuns(ci, policy, BUILD).map((bound) => bound.check.conclusion)).toEqual(["failure"]);
  });

  test("C4: both attempts of a re-run job bind, each with its own attempt", async () => {
    const c4 = capture("rerun-attempts.json");
    const raw = c4.run_after;
    const listings: Listings = {
      runs: [raw],
      jobs: { [raw.id]: c4.jobs_after_filter_all.jobs },
      checkRuns: c4.check_runs_after_filter_all.check_runs,
      pulls: [raw.pull_requests[0]],
      events: [],
    };
    const ci = await fetchCiEvidence(fakeListings(listings).get, argsFor(raw, 4));
    expect(boundCheckRuns(ci, policy, BUILD).map((bound) => bound.job?.runAttempt).sort()).toEqual([1, 2]);
  });
});

describe("fetchCiEvidence(): which listings it reads", () => {
  test("jobs and check runs are read with filter=all, never filter=latest", async () => {
    const { fake, evidence: ci } = fetchWith({});
    await ci;
    const filtered = fake.requests.filter((path) => path.includes("/jobs?") || path.includes("/check-runs?"));
    expect(filtered).toHaveLength(2);
    for (const path of filtered) expect(path).toContain("filter=all");
  });

  // The fake applies the head filter to the decoded query, as GitHub does (C3), so an unencoded ref
  // finds nothing. fix#12 would also cut the request off at the "#".
  test.each(["feature/x", "fix#12", "a+b", "a&b=c"])("the head ref %s is percent-encoded, and a closed pull request on it is counted", async (ref) => {
    const pull = (number: number, repoId = 2001) => ({ id: number, number, head: { ref, repo: { id: repoId } } });
    const { fake, evidence: ci } = fetchWith({ pulls: [pull(1), pull(2)] }, { headRef: ref });
    expect((await ci).otherPullsOnHeadRef).toBe(1);
    expect(fake.requests.some((path) => path.includes(`state=all&head=owner:${encodeURIComponent(ref)}&`))).toBe(true);
  });

  // GitHub's filter already does this, so only an answer it did not filter shows the check in code.
  test("a listed pull request with another head branch is not counted", async () => {
    const own = FORGED.pulls[0];
    const other = { ...own, id: 2, number: 2, head: { ...own.head, ref: "feat/other" } };
    const unfiltered = (listed: unknown[]) => (listing: keyof Listings, page: number) => (listing === "pulls" ? (page === 1 ? listed : []) : undefined);
    expect((await fetchWith({}, {}, unfiltered([own, other])).evidence).otherPullsOnHeadRef).toBe(0);
    await expect(fetchWith({}, {}, unfiltered([{ ...other, number: FORGED_ARGS.pr }])).evidence).rejects.toThrow("pull request");
  });

  // Read last, a run could be listed that a second pull request started after the pulls listing said
  // there was none. Read first, that run is not in the listing.
  test("the runs are read before the pull requests and the events", async () => {
    const { fake, evidence: ci } = fetchWith({});
    await ci;
    const at = (part: string) => fake.requests.flatMap((path, i) => (path.includes(part) ? [i] : []));
    for (const later of ["/pulls?", "/events?"]) expect(Math.max(...at("/actions/runs?"))).toBeLessThan(Math.min(...at(later)));
  });

  test("a pull request from a fork's branch of the same name, or a deleted repository's, is not counted", async () => {
    const own = FORGED.pulls[0];
    const from = (number: number, repo: unknown) => ({ ...own, id: number, number, head: { ...own.head, repo } });
    expect((await fetchWith({ pulls: [own, from(2, { id: 2002 }), from(3, null)] }).evidence).otherPullsOnHeadRef).toBe(0);
  });

  // An empty answer to the head filter is what an encoding mistake looks like (C3).
  test("a pulls listing without this pull request is an error, not zero others", async () => {
    await expect(fetchWith({ pulls: [] }).evidence).rejects.toThrow("pull request");
  });

  test.each(["base_ref_changed", "automatic_base_change_succeeded"])("a %s event marks the base as changed", async (event) => {
    const events = [...Array.from({ length: 100 }, (_, i) => ({ id: i + 1, event: "labeled" })), { id: 500, event }];
    expect((await fetchWith({ events: events.slice(0, 100) }).evidence).baseRefChanged).toBe(false);
    expect((await fetchWith({ events }).evidence).baseRefChanged).toBe(true);
  });

  test("no jobs are read for a run that does not bind", async () => {
    const { fake, evidence: ci } = fetchWith({ events: [{ id: 1, event: "base_ref_changed" }] });
    expect((await ci).jobs).toEqual([]);
    expect(fake.requests.some((path) => path.includes("/jobs"))).toBe(false);
  });

  test("an empty head branch is an error, since a run GitHub names no head branch for would equal it", async () => {
    await expect(fetchWith({}, { headRef: "" }).evidence).rejects.toThrow();
  });
});

describe("fetchCiEvidence(): a listing that cannot be read whole", () => {
  const raw = { runs: realRun, jobs: realJob, checkRuns: FORGED.checkRuns[1], pulls: FORGED.pulls[0], events: { id: 1, event: "labeled" } };
  const keys = { runs: "workflow_runs", jobs: "jobs", checkRuns: "check_runs" } as const;
  const many = (listing: keyof Listings, from: number, count: number) => Array.from({ length: count }, (_, i) => ({ ...raw[listing], id: from + i }));
  const COUNTED = ["runs", "jobs", "checkRuns"] as const;
  const PLAIN = ["pulls", "events"] as const;

  // Each answers one listing itself and lets the fake answer the rest.
  const answering = (target: keyof Listings, pages: (page: number) => unknown) => {
    const { fake, evidence: ci } = fetchWith({}, {}, (listing, page) => (listing === target ? pages(page) : undefined));
    return { fake, attempt: ci.then(() => "read", (error: Error) => error.message) };
  };

  test.each(COUNTED)("%s: short of total_count, or with none, is an error", async (listing) => {
    const key = keys[listing];
    expect(await answering(listing, (page) => ({ total_count: 150, [key]: page === 1 ? many(listing, 1000, 100) : [] })).attempt).toContain("total_count");
    expect(await answering(listing, () => ({ [key]: [raw[listing]] })).attempt).toContain("total_count");
    expect(await answering(listing, () => ({ total_count: "1", [key]: [raw[listing]] })).attempt).toContain("total_count");
    expect(await answering(listing, () => ({ total_count: 0, [key]: [raw[listing]] })).attempt).toContain("total_count");
    expect(await answering(listing, () => ({ total_count: 1, [key]: null })).attempt).not.toBe("read");
  });

  test.each(COUNTED)("%s: every page is read, up to total_count", async (listing) => {
    const page2 = many(listing, 5000, 1);
    const { fake, attempt } = answering(listing, (page) => ({ total_count: 101, [keys[listing]]: page === 1 ? many(listing, 1000, 100) : page2 }));
    // The runs here all bind, so each one's jobs are read, and the fake holds none for these ids.
    expect(await attempt).toBe("read");
    expect(fake.requests.some((path) => path.includes("page=2"))).toBe(true);
  });

  test.each(COUNTED)("%s: a total_count that changes between pages is an error", async (listing) => {
    const pages = (page: number) => ({ total_count: 100 + page, [keys[listing]]: many(listing, page * 1000, page === 1 ? 100 : 2) });
    expect(await answering(listing, pages).attempt).toContain("changed");
  });

  test.each([...COUNTED, ...PLAIN])("%s: a page that repeats is an error, not an endless read", async (listing) => {
    const items = listing === "pulls" ? [raw.pulls, ...many(listing, 1000, 99)] : many(listing, 1000, 100);
    const { fake, attempt } = answering(listing, () => (listing === "pulls" || listing === "events" ? items : { total_count: 300, [keys[listing]]: items }));
    expect(await attempt).toContain("repeated");
    expect(fake.requests.length).toBeLessThan(10);
  });

  test.each([...COUNTED, ...PLAIN])("%s: a listing longer than ten pages is an error", async (listing) => {
    const pages = (page: number) => {
      const items = many(listing, page * 1000, 100);
      return listing === "pulls" || listing === "events" ? items : { total_count: 5000, [keys[listing]]: items };
    };
    const { fake, attempt } = answering(listing, pages);
    expect(await attempt).not.toBe("read");
    expect(fake.requests.filter((path) => path.includes("page=11"))).toEqual([]);
  });

  // GitHub does not say a page of a plain listing is always full, and a retarget on a later page would
  // be missed.
  test("events: a short page is not taken for the last one", async () => {
    const { attempt, fake } = answering("events", (page) => (page === 1 ? many("events", 1, 3) : page === 2 ? [{ id: 9, event: "labeled" }] : []));
    expect(await attempt).toBe("read");
    expect(fake.requests.filter((path) => path.includes("/events"))).toHaveLength(3);
  });

  test.each(PLAIN)("%s: an answer that is not a list is an error", async (listing) => {
    expect(await answering(listing, () => ({ message: "x" })).attempt).not.toBe("read");
  });
});

// One field at a time, removed or given the wrong type, on otherwise good records. Each must be an error
// or leave the check unbound.
describe("fetchCiEvidence(): a record GitHub did not fill in", () => {
  const WRONG: Array<[string, unknown]> = [["missing", undefined], ["null", null], ["an object", {}], ["a numeric string", "1"], ["zero", 0], ["a fraction", 1.5], ["empty text", ""]];
  const RUN_FIELDS = ["id", "event", "path", "head_sha", "head_branch", "head_repository", "head_repository.id", "created_at", "run_attempt", "pull_requests", "pull_requests.0", "pull_requests.0.number", "pull_requests.0.base", "pull_requests.0.base.ref"];
  const JOB_FIELDS = ["id", "run_id", "run_attempt", "check_run_url", "runner_id", "steps"];
  const CHECK_FIELDS = ["id", "name", "app", "app.slug", "head_sha"];
  // The type of these is checked, but empty text is a value GitHub could in principle send, and null is
  // what it sends for the conclusion of an unfinished job. A run's status may be null too, and reads as
  // not completed.
  const TEXT_FIELDS = [["runs", "status"], ["jobs", "name"], ["jobs", "status"], ["checkRuns", "status"], ["jobs", "conclusion"], ["checkRuns", "conclusion"]] as const;

  const withField = (record: any, path: string, value: unknown) => {
    const copy = structuredClone(record);
    const steps = path.split(".");
    const last = steps.pop()!;
    const parent = steps.reduce((node, step) => node[step], copy);
    if (value === undefined && !Array.isArray(parent)) delete parent[last];
    else parent[last] = value;
    return copy;
  };
  const outcome = async (listing: "runs" | "jobs" | "checkRuns", path: string, value: unknown) => {
    const record = withField(listing === "runs" ? realRun : listing === "jobs" ? realJob : FORGED.checkRuns[1], path, value);
    const listings: Partial<Listings> = {
      runs: listing === "runs" ? [record] : [realRun],
      jobs: { [realRun.id]: [listing === "jobs" ? record : realJob] },
      checkRuns: [listing === "checkRuns" ? record : FORGED.checkRuns[1]],
    };
    // The fake applies GitHub's own head_sha filter, which a broken record would never pass.
    const answer = (asked: keyof Listings) => (asked === "runs" ? { total_count: 1, workflow_runs: listings.runs } : undefined);
    return fetchWith(listings, {}, answer).evidence.then((ci) => boundCheckRuns(ci, policy, BUILD).length, () => "error" as const);
  };

  test("the same records unbroken bind", async () => {
    expect(await outcome("runs", "event", "pull_request")).toBe(1);
  });

  test.each([
    ...RUN_FIELDS.map((field) => ["runs", field] as const),
    ...JOB_FIELDS.map((field) => ["jobs", field] as const),
    ...CHECK_FIELDS.map((field) => ["checkRuns", field] as const),
  ])("%s: %s", async (listing, field) => {
    for (const [label, value] of WRONG) expect([label, await outcome(listing, field, value)]).not.toEqual([label, 1]);
  });

  test.each(TEXT_FIELDS)("%s: %s is an error when it is missing or not text", async (listing, field) => {
    for (const value of [undefined, {}, 1]) expect(await outcome(listing, field, value)).toBe("error");
  });

  test("a run with no status binds and withholds", async () => {
    const ci = await fetchWith({ runs: [{ ...realRun, status: null }] }).evidence;
    expect(boundRunIds(ci, policy.ciWorkflowPath).ids.size).toBe(1);
    expect(bindRequiredChecks(ci, policy).incomplete).toHaveLength(1);
  });

  test.each([
    "https://api.github.com/repos/owner/example/check-runs/",
    `https://api.github.com/repos/owner/example/check-runs/${"9".repeat(30)}`,
    `https://api.github.com/repos/owner/example/check-runs/${realJob.id}x`,
    `https://api.github.com/repos/owner/example/check-suites/${realJob.id}`,
  ])("a job whose check_run_url is %s is an error", async (url) => {
    expect(await outcome("jobs", "check_run_url", url)).toBe("error");
  });

  test("a job of another run, or a check run on another commit, is an error", async () => {
    expect(await outcome("jobs", "run_id", 5)).toBe("error");
    expect(await outcome("checkRuns", "head_sha", "9".repeat(40))).toBe("error");
  });

  // Dropping a record it cannot read could hide a failure behind an older pass.
  test("a run whose creation time does not sort as text is an error", async () => {
    expect(await outcome("runs", "created_at", "2026-12-25T01:40:13+02:00")).toBe("error");
  });
});
