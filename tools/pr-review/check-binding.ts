// Which check runs count for a required check (#146). Any workflow in a repository can report a check
// under any name as the same app, so a name and an app prove nothing. A check run counts only when it
// is a job of a workflow run that is this pull request's own CI, and a success only when that job ran.
// Every result that counts has to be a success, and only a later success excuses a cancelled one.
// The full rule and the reasons for it are in the design (docs/superpowers/specs/
// 2026-11-11-portable-pr-review-design.md, `requiredChecks`). The live captures it rests on are in
// acceptance/live-captures.md, C1 to C4.
//
// Pure functions over CiEvidence, which github.ts fetches and local-source.ts makes up.

import { checkWorkflowPath } from "./repo-policy";
import { CODE_SCANNING_APP_SLUG, type CheckRun, type CiEvidence, type JobRecord, type RepoPolicy, type RequiredCheck, type WorkflowRunRecord } from "./types";

// The job and the run are both there or both null. Null means a code-scanning check, which has neither,
// so nothing can be ordered against it: no later run or attempt excuses a cancelled one.
export type BoundCheck = { check: CheckRun; job: JobRecord; run: WorkflowRunRecord } | { check: CheckRun; job: null; run: null };

// The runs of one workflow that are this pull request's own CI, and why there are none when there are
// none. A run names every open pull request on its head branch, not the one that started it (C2). So the
// listing alone proves nothing, and nothing binds when another pull request ever used this head branch
// or this one ever had another base.
export function boundRunIds(ci: CiEvidence, workflowPath: string): { ids: ReadonlySet<number>; reason: string | null } {
  const none = (reason: string) => ({ ids: new Set<number>(), reason });
  if (ci.otherPullsOnHeadRef !== 0) return none("another pull request, open or closed, has the same head branch");
  if (ci.baseRefChanged !== false) return none("the pull request's base branch was changed after it was opened");
  const ids = new Set(
    ci.runs
      .filter(
        (run) =>
          run.event === "pull_request" &&
          run.path === workflowPath &&
          run.headSha === ci.headSha &&
          run.headBranch === ci.headRef &&
          run.headRepositoryId === ci.repoId &&
          run.pullRequests.some((pull) => pull.number === ci.prNumber && pull.baseRef === ci.defaultBranch),
      )
      .map((run) => run.id),
  );
  return ids.size === 0 ? none("no run of the check's workflow is this pull request's own CI") : { ids, reason: null };
}

export function boundCheckRuns(ci: CiEvidence, policy: RepoPolicy, required: RequiredCheck): BoundCheck[] {
  const named = ci.checkRuns.filter((check) => check.name === required.name && check.appSlug === required.appSlug);
  if (required.appSlug === CODE_SCANNING_APP_SLUG) return codeScanningChecks(named);
  const { ids } = boundRunIds(ci, checkWorkflowPath(policy, required));
  const runs = new Map(ci.runs.filter((run) => ids.has(run.id)).map((run) => [run.id, run]));
  return named.flatMap((check) =>
    ci.jobs.flatMap((job) => {
      const run = runs.get(job.runId);
      if (run === undefined || job.checkRunId !== check.id) return [];
      // Either record is enough, because the two listings are read at different moments.
      const succeeded = check.conclusion === "success" || job.conclusion === "success";
      return succeeded && !jobRan(job) ? [] : [{ check, job, run }];
    }),
  );
}

// GitHub lists a check run created through the API as a job of the real run, with no runner and no
// steps (C1). Asked of a success only. A skipped job, or one cancelled while queued, may have neither
// too, and dropping it could let an older pass stand. GitHub documents none of this, so C1 is captured
// again if the jobs listing changes.
function jobRan(job: JobRecord): boolean {
  return job.runnerId !== null && job.runnerId > 0 && job.stepCount >= 1;
}

// Weaker than the rule above, and the only checks it is for are code scanning's. The check of its
// default setup is not a job of any workflow file in the repository, so there is no run or job to tie it
// to, and it counts on its name and app on the head commit alone. Nothing here shows which analysis or
// which pull request produced it. hub-config.ts refuses a policy made only of such checks.
function codeScanningChecks(named: readonly CheckRun[]): BoundCheck[] {
  return named.map((check) => ({ check, job: null, run: null }));
}

// A bound run of the check's workflow that holds no result for the check: cancelled before its jobs
// existed, or holding only a success that did not count. It never got to test, so it is combined as a
// cancelled result. Left out, it would let an older pass stand beside it. A run that has not completed
// withholds approval whatever this makes of it (bindRequiredChecks).
export type RunWithoutResult = { check: null; job: null; run: WorkflowRunRecord };

const FAILED_CONCLUSIONS: ReadonlySet<string | null> = new Set(["failure", "timed_out"]);

// The check run and its job are listed at different moments, so they can disagree. A failure on either
// one is a failure. A success or a cancel has to be on both, and anything else is "other".
function outcomeOf({ check, job }: BoundCheck | RunWithoutResult): "success" | "failed" | "cancelled" | "other" {
  if (check === null) return "cancelled";
  const conclusions = (job === null ? [check] : [check, job]).map((record) => (record.status === "completed" ? record.conclusion : null));
  if (conclusions.some((conclusion) => FAILED_CONCLUSIONS.has(conclusion))) return "failed";
  if (conclusions.every((conclusion) => conclusion === "success")) return "success";
  return conclusions.every((conclusion) => conclusion === "cancelled") ? "cancelled" : "other";
}

// Attempts order results inside one run and creation times order runs, since a re-run keeps its run's
// creation time (C4). A time that does not parse is NaN, which is later than nothing and earlier than
// nothing. Two results in the same attempt have no order, so neither excuses the other.
function isLater(success: BoundCheck, cancelled: BoundCheck | RunWithoutResult): boolean {
  if (success.run === null || cancelled.run === null) return false;
  if (success.run.id === cancelled.run.id) return cancelled.job !== null && success.job.runAttempt > cancelled.job.runAttempt;
  return Date.parse(success.run.createdAt) > Date.parse(cancelled.run.createdAt);
}

// One required check's results, combined strictly: each stands on its own, so two successes in the same
// attempt pass and a failure beside a success fails. The one exception is a cancelled result with a
// later success, which is what concurrency cancel-in-progress and a re-run to green leave behind. The
// caller passes the runs without a result too, as bindRequiredChecks does.
export function combineRequiredCheck(
  bound: ReadonlyArray<BoundCheck | RunWithoutResult>,
  required: RequiredCheck,
): { state: "passed"; reason: null } | { state: "failed" | "incomplete"; reason: string } {
  const because = (rule: string) => `required check "${required.name}" ${rule}`;
  if (bound.length === 0) return { state: "incomplete", reason: because("has no result that counts on the head commit") };
  const successes = bound.filter((result): result is BoundCheck => outcomeOf(result) === "success");
  const rest = bound.filter((result) => outcomeOf(result) !== "success");
  if (rest.some((result) => outcomeOf(result) === "failed")) {
    return { state: "failed", reason: because("concluded a failing result on at least one of its runs") };
  }
  if (rest.some((result) => outcomeOf(result) !== "cancelled")) {
    return { state: "incomplete", reason: because("has a run that is not a completed success") };
  }
  if (rest.some((cancelled) => !successes.some((success) => isLater(success, cancelled)))) {
    return { state: "incomplete", reason: because("has a run that was cancelled or holds no result that counts, with no later success") };
  }
  return { state: "passed", reason: null };
}

// Every required check's reasons. A policy with no required checks gives none, so the caller refuses
// that policy itself.
//
// A check waits for every bound run of its workflow to complete. A re-run keeps the run's id, so while it
// is queued the pass of the attempt before it still stands alone. The run's status shows that, and its
// attempt number does not: a re-run of only the failed jobs may leave a check that passed with no result
// in the new attempt, and no capture shows how GitHub lists that. So an attempt cancelled before its jobs
// existed leaves the older pass standing. That is accepted (docs/decision-log.md, 2026-12-28).
export function bindRequiredChecks(ci: CiEvidence, policy: RepoPolicy): { failed: string[]; incomplete: string[] } {
  const reasons = { failed: [] as string[], incomplete: [] as string[] };
  for (const required of policy.requiredChecks) {
    const bound = boundCheckRuns(ci, policy, required);
    let missing: RunWithoutResult[] = [];
    let unfinished = false;
    if (required.appSlug !== CODE_SCANNING_APP_SLUG) {
      const { ids, reason } = boundRunIds(ci, checkWorkflowPath(policy, required));
      if (reason !== null) {
        reasons.incomplete.push(`required check "${required.name}" has no result that counts: ${reason}`);
        continue;
      }
      const runs = ci.runs.filter((run) => ids.has(run.id));
      const answered = new Set(bound.map((result) => result.run?.id));
      missing = runs.filter((run) => !answered.has(run.id)).map((run) => ({ check: null, job: null, run }));
      unfinished = runs.some((run) => run.status !== "completed");
    }
    const { state, reason } = combineRequiredCheck([...bound, ...missing], required);
    if (unfinished && state !== "failed") reasons.incomplete.push(`required check "${required.name}" has a run of its workflow that has not completed`);
    else if (state !== "passed") reasons[state].push(reason);
  }
  return reasons;
}
