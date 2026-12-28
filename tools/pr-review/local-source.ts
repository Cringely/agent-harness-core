// A PrSource over two commits in a local repository, with no GitHub access. It exists for the
// offline acceptance runs in tools/pr-review/acceptance/offline.ts, where the diff under review is
// a historical one (round one of #98) or a fixture built on top of it, neither of which can be
// opened as a pull request against master today.
//
// CI's result is not something a local repository knows, so the caller states it with `checks`,
// and syntheticCiEvidence() turns that statement into CI evidence for the policy's required checks.
// The policy (#318) also names the workflow and the documents read at the base commit.

import { collectSidePinProblems } from "./ci-pins";
import { uncoveredDiffPaths } from "./diff-coverage";
import { checkWorkflowPath, extraWorkflowPaths, policyPathsProblem } from "./repo-policy";
import { readPolicyDocs, selectHeadFiles } from "./snapshot";
import { CODE_SCANNING_APP_SLUG, type CiEvidence, type FileText, type IssueText, type PrSnapshot, type PrSource, type RepoPolicy } from "./types";

export type SyntheticChecks = "passed" | "failed" | "incomplete";

// One run of each workflow the policy names, with one job per required check, in the shape
// check-binding.ts binds. A code-scanning check gets a check run and no job, as on GitHub. The first
// check carries the state and every other one passes.
export function syntheticCiEvidence(
  state: SyntheticChecks,
  policy: RepoPolicy,
  ids: Pick<CiEvidence, "repoId" | "prNumber" | "headSha" | "headRef" | "defaultBranch">,
): CiEvidence {
  const paths = [policy.ciWorkflowPath, ...extraWorkflowPaths(policy)];
  const checks = policy.requiredChecks.map((required, i) => {
    const conclusion = i > 0 || state === "passed" ? "success" : state === "failed" ? "failure" : null;
    const result = { id: i + 1, name: required.name, status: conclusion === null ? "in_progress" : "completed", conclusion };
    return { required, result };
  });
  return {
    ...ids,
    runs: paths.map((path, i) => ({
      id: i + 1,
      event: "pull_request",
      path,
      headSha: ids.headSha,
      headBranch: ids.headRef,
      headRepositoryId: ids.repoId,
      createdAt: "2026-01-01T00:00:00Z",
      runAttempt: 1,
      status: "completed",
      pullRequests: [{ number: ids.prNumber, baseRef: ids.defaultBranch }],
    })),
    jobs: checks
      .filter(({ required }) => required.appSlug !== CODE_SCANNING_APP_SLUG)
      .map(({ required, result }) => ({
        ...result,
        runId: paths.indexOf(checkWorkflowPath(policy, required)) + 1,
        runAttempt: 1,
        checkRunId: result.id,
        runnerId: 1,
        stepCount: 1,
      })),
    checkRuns: checks.map(({ required, result }) => ({ ...result, appSlug: required.appSlug })),
    otherPullsOnHeadRef: 0,
    baseRefChanged: false,
  };
}

export interface LocalSourceOptions {
  repoDir: string;
  base: string;
  head: string;
  checks: SyntheticChecks;
  policy: RepoPolicy;
  harnessStandards: readonly FileText[];
  issues?: IssueText[];
  title?: string;
  body?: string;
}

function git(repoDir: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed with exit code ${proc.exitCode}: ${proc.stderr.toString().trim().slice(0, 300)}`);
  }
  return proc.stdout.toString();
}

function gitOrNull(repoDir: string, args: string[]): string | null {
  const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" });
  return proc.exitCode === 0 ? proc.stdout.toString() : null;
}

export class LocalGitSource implements PrSource {
  constructor(private readonly options: LocalSourceOptions) {
    const problem = policyPathsProblem(options.policy);
    if (problem !== null) throw new Error(`in the policy, ${problem}`);
  }

  async snapshot(): Promise<PrSnapshot> {
    const { repoDir } = this.options;
    const baseSha = git(repoDir, ["rev-parse", "--verify", `${this.options.base}^{commit}`]).trim();
    const headSha = git(repoDir, ["rev-parse", "--verify", `${this.options.head}^{commit}`]).trim();

    // The prefixes and the submodule format are what diff-coverage.ts reads. The operator's git config
    // can change both.
    const format = ["--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"];
    const diff = git(repoDir, ["diff", ...format, baseSha, headSha]);
    // --no-renames lists both sides of a rename, which is what the coverage rules in verdict.ts need.
    const changedFiles = git(repoDir, ["diff", "--name-only", "-z", "--no-renames", baseSha, headSha]).split("\0").filter(Boolean);
    const commitMessages = git(repoDir, ["log", "--reverse", "--format=%B%x00", `${baseSha}..${headSha}`])
      .split("\0")
      .map((message) => message.trim())
      .filter(Boolean);

    const candidates: FileText[] = [];
    for (const path of changedFiles) {
      const content = gitOrNull(repoDir, ["show", `${headSha}:${path}`]);
      if (content !== null) candidates.push({ path, content });
    }
    const { headFiles, omittedFiles } = selectHeadFiles(candidates);

    const readAtBase = (path: string) => gitOrNull(repoDir, ["show", `${baseSha}:${path}`]);
    const policyDocs = await readPolicyDocs(this.options.policy, readAtBase);

    const extraWorkflowTexts: Record<string, string | null> = {};
    for (const path of extraWorkflowPaths(this.options.policy)) extraWorkflowTexts[path] = readAtBase(path);
    const ciPinProblems = await collectSidePinProblems(this.options.policy, {
      base: async (path) => readAtBase(path),
      head: async (path) => gitOrNull(repoDir, ["show", `${headSha}:${path}`]),
    });

    // There is no GitHub repository behind this source, so the revisions the caller named stand in
    // for the branches, and nothing here is public: a snapshot from this source is never posted.
    const place = { repoId: 0, headRef: this.options.head, defaultBranch: this.options.base };

    return {
      repo: "local",
      number: null,
      title: this.options.title ?? "(local review)",
      body: this.options.body ?? "",
      baseSha,
      headSha,
      isOpen: true,
      diff,
      changedFiles,
      // git diff --name-only lists every changed path; there is no ceiling to fall short of.
      changedFilesComplete: true,
      uncoveredDiffPaths: uncoveredDiffPaths(diff, changedFiles),
      commitMessages,
      headFiles,
      omittedFiles,
      linkedIssues: this.options.issues ?? [],
      harnessStandards: [...this.options.harnessStandards],
      ...policyDocs,
      ...place,
      isPublic: false,
      workflowText: readAtBase(this.options.policy.ciWorkflowPath),
      extraWorkflowTexts,
      ciPinProblems,
      ci: syntheticCiEvidence(this.options.checks, this.options.policy, { ...place, prNumber: 0, headSha }),
    };
  }
}
