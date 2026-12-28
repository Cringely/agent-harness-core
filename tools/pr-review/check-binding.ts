// Which check runs count for a required check (#146). Any workflow in a repository can report a check
// under any name as the same app, so a name and an app prove nothing. A check run counts only when it
// is a job of a workflow run that is this pull request's own CI, and a success only when that job ran.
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
