// The live PrSource and ReviewPoster, over the GitHub REST API with the App's installation token, and the
// hub's CandidateReader over the same requests.
// One token is minted on first use and serves the whole run; it lives in this object and nowhere else.
//
// Refused outright, before any review: a pull request from a fork (its author has no write access
// here and the review of an outside contribution stays a human's call), and a pull request into any
// branch but the repository's default (its base commit is where the project standards come from, and
// only the default branch's history is trusted). Both throw RefusalError, the same class every other
// deliberate refusal in this tool throws, so cli.ts's exitCodeFor can tell "the tool refused on
// purpose" from "the tool broke" without inspecting a message string.
//
// A pull request's own diff and file listing describe whatever its head happens to be at the moment
// of each call, not the two commits this snapshot is pinned to. A push between the calls below would
// otherwise let one commit's diff sit beside another commit's file listing and check runs, with the
// review then posted pinned to the first. The diff is fetched from the compare API against the exact
// base and head SHAs already read, and the pull request is re-read once more after the file listing
// and commits to confirm its head has not moved and its changed_files count has not changed. This
// narrows the window; it does not close it. pipeline.ts's own head re-check, immediately before
// posting, is what catches a push landing after this function returns.

import { GITHUB_API, githubHeaders } from "./app-auth";
import type { CandidateFacts } from "./candidates";
import { bindRequiredChecks, boundRunIds } from "./check-binding";
import { collectSidePinProblems } from "./ci-pins";
import { uncoveredDiffPaths, type ListedFile } from "./diff-coverage";
import { extraWorkflowPaths, policyPathsProblem } from "./repo-policy";
import { linkedIssueNumbers, readPolicyDocs, selectHeadFiles, shareReads } from "./snapshot";
import {
  MAX_HEAD_FILE_FETCHES,
  RefusalError,
  SHA_RE,
  WrongBotUserError,
  parseRepo,
  type CheckRun,
  type CiEvidence,
  type FileText,
  type InstallationToken,
  type IssueText,
  type JobRecord,
  type PostedReview,
  type PrSnapshot,
  type PrSource,
  type RepoPolicy,
  type ReviewEvent,
  type ReviewPoster,
  type TokenMinter,
  type WorkflowRunRecord,
} from "./types";

const PER_PAGE = 100;
// GitHub lists at most 3,000 files for a pull request, 100 per page.
export const MAX_FILE_PAGES = 30;
// Bounds every listing fetchCiEvidence reads. A longer one is an error, never a partial answer.
const MAX_CI_PAGES = 10;
// GitHub records its own change of a base branch, made when the old one is merged and deleted, as a
// different event from a person's.
const BASE_CHANGE_EVENTS: ReadonlySet<string> = new Set(["base_ref_changed", "automatic_base_change_succeeded"]);

const EXPECTED_REVIEW_STATE: Readonly<Record<ReviewEvent, string>> = {
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
  COMMENT: "COMMENTED",
};

interface PullData {
  state?: string;
  title?: string | null;
  body?: string | null;
  changed_files?: number;
  head?: { sha?: string; ref?: unknown; repo?: { id?: unknown; full_name?: string } | null };
  base?: { sha?: string; ref?: string; repo?: { private?: unknown } | null };
}

interface FileData {
  filename: string;
  previous_filename?: string;
  status?: string;
  additions?: unknown;
  deletions?: unknown;
}

async function describeFailure(method: string, path: string, response: Response): Promise<string> {
  let message = "";
  try {
    const data = (await response.json()) as { message?: unknown };
    if (typeof data.message === "string") message = `: ${data.message.slice(0, 200)}`;
  } catch {
    // Not JSON; the status says enough.
  }
  // Without the query, which holds the head branch name on the pulls listing: its author chose that text.
  return `GitHub ${method} ${path.split("?")[0]} returned ${response.status}${message}`;
}

// Every field is required in its exact type. A repository whose visibility could not be read must
// not pass for public or private, and its id is what a fork is told apart by.
function repositoryFacts(data: { id?: unknown; private?: unknown; default_branch?: unknown }): Pick<PrSnapshot, "repoId" | "isPublic" | "defaultBranch"> {
  if (typeof data.id !== "number" || !Number.isSafeInteger(data.id) || data.id < 1) throw new Error("GitHub returned no valid id for the repository");
  if (typeof data.private !== "boolean") throw new Error("GitHub did not say whether the repository is private");
  if (typeof data.default_branch !== "string" || data.default_branch === "") throw new Error("GitHub returned no default branch for the repository");
  return { repoId: data.id, isPublic: !data.private, defaultBranch: data.default_branch };
}

type Json = Record<string, unknown>;
type GetJson = (path: string) => Promise<unknown>;

const unreadable = (what: string) => new Error(`GitHub returned ${what} this reviewer cannot read`);

function objectOf(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw unreadable(what);
  return value as Json;
}

function listOf(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw unreadable(what);
  return value;
}

function positiveOf(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw unreadable(what);
  return value;
}

function textOf(value: unknown, what: string): string {
  if (typeof value !== "string") throw unreadable(what);
  return value;
}

// Null is GitHub's answer for a field that has no value. A field left out is not an answer.
const nullOr = <T>(value: unknown, what: string, read: (value: unknown, what: string) => T): T | null => (value === null ? null : read(value, what));

// Each record below is an error when a field is missing or of the wrong type. Leaving the record out
// instead could hide a failing run behind an older pass.

function runOf(value: unknown): WorkflowRunRecord {
  const run = objectOf(value, "a workflow run");
  const createdAt = textOf(run.created_at, "a workflow run's created_at");
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(createdAt)) throw unreadable("a workflow run's created_at");
  const headRepository = nullOr(run.head_repository, "a workflow run's head_repository", objectOf);
  return {
    id: positiveOf(run.id, "a workflow run's id"),
    event: textOf(run.event, "a workflow run's event"),
    path: textOf(run.path, "a workflow run's path"),
    headSha: textOf(run.head_sha, "a workflow run's head_sha"),
    headBranch: nullOr(run.head_branch, "a workflow run's head_branch", textOf) ?? "",
    headRepositoryId: headRepository === null ? null : positiveOf(headRepository.id, "a workflow run's head_repository"),
    createdAt,
    runAttempt: positiveOf(run.run_attempt, "a workflow run's run_attempt"),
    status: nullOr(run.status, "a workflow run's status", textOf) ?? "",
    pullRequests: (nullOr(run.pull_requests, "a workflow run's pull_requests", listOf) ?? []).map((item) => {
      const pull = objectOf(item, "a workflow run's pull request");
      const base = objectOf(pull.base, "a workflow run's pull request");
      return { number: positiveOf(pull.number, "a workflow run's pull request"), baseRef: textOf(base.ref, "a workflow run's pull request") };
    }),
  };
}

function jobOf(value: unknown, runId: number): JobRecord {
  const job = objectOf(value, "a job");
  if (job.run_id !== runId) throw new Error("GitHub returned a job of a run other than the one asked for");
  // The only link from a job to its check run.
  const checkRunId = /\/check-runs\/([0-9]+)$/.exec(textOf(job.check_run_url, "a job's check_run_url"))?.[1];
  return {
    id: positiveOf(job.id, "a job's id"),
    runId,
    runAttempt: positiveOf(job.run_attempt, "a job's run_attempt"),
    checkRunId: positiveOf(Number(checkRunId), "a job's check_run_url"),
    name: textOf(job.name, "a job's name"),
    status: textOf(job.status, "a job's status"),
    conclusion: nullOr(job.conclusion, "a job's conclusion", textOf),
    // No runner, an id of 0 and no steps all read as "did not run", which keeps a success from counting.
    runnerId: job.runner_id === undefined || job.runner_id === null || job.runner_id === 0 ? null : positiveOf(job.runner_id, "a job's runner_id"),
    stepCount: job.steps === undefined || job.steps === null ? 0 : listOf(job.steps, "a job's steps").length,
  };
}

function checkRunOf(value: unknown, headSha: string): CheckRun {
  const check = objectOf(value, "a check run");
  if (check.head_sha !== headSha) throw new Error("GitHub returned a check run for a commit other than the one under review");
  const app = nullOr(check.app, "a check run's app", objectOf);
  return {
    id: positiveOf(check.id, "a check run's id"),
    name: textOf(check.name, "a check run's name"),
    appSlug: app === null ? "" : textOf(app.slug, "a check run's app"),
    status: textOf(check.status, "a check run's status"),
    conclusion: nullOr(check.conclusion, "a check run's conclusion", textOf),
  };
}

// The items of one page, added to those of the pages before it. A listing that grows while it is read
// moves an item onto the next page, so an id seen twice means others may have been missed.
function addPage<T extends { id: number }>(byId: Map<number, T>, items: readonly T[], label: string): void {
  for (const item of items) {
    if (byId.has(item.id)) throw new Error(`GitHub repeated an entry of the ${label} listing while it was being read`);
    byId.set(item.id, item);
  }
}

const pageOf = (path: string, page: number) => `${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`;

// Every item of a listing that reports its own total_count, or an error.
async function countedListing<T extends { id: number }>(get: GetJson, path: string, key: string, label: string, read: (value: unknown) => T): Promise<T[]> {
  const byId = new Map<number, T>();
  let total: number | null = null;
  for (let page = 1; page <= MAX_CI_PAGES; page++) {
    const answer = objectOf(await get(pageOf(path, page)), `a ${label} listing`);
    const count = answer.total_count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error(`GitHub returned no total_count for the ${label} listing`);
    if (total !== null && count !== total) throw new Error(`GitHub's ${label} listing changed while it was being read`);
    total = count;
    const items = listOf(answer[key], `a ${label} listing`);
    addPage(byId, items.map(read), label);
    if (byId.size >= total || items.length === 0) break;
  }
  if (byId.size !== total) throw new Error(`GitHub's ${label} listing never reached its own reported total_count`);
  return [...byId.values()];
}

// Every item of a listing that is a bare array. Only an empty page ends it: GitHub does not say that a
// short page is the last one.
async function plainListing<T extends { id: number }>(get: GetJson, path: string, label: string, read: (value: unknown) => T): Promise<T[]> {
  const byId = new Map<number, T>();
  for (let page = 1; page <= MAX_CI_PAGES; page++) {
    const items = listOf(await get(pageOf(path, page)), `a ${label} listing`);
    if (items.length === 0) return [...byId.values()];
    addPage(byId, items.map(read), label);
  }
  throw new Error(`GitHub's ${label} listing is longer than this reviewer reads`);
}

// What GitHub reports about CI on one pull request's head commit, for check-binding.ts. Any listing that
// errors, or that cannot be read whole, throws, so nothing binds on half an answer. Jobs are read only
// for the runs that bind. Jobs and check runs are read with filter=all, because the default drops the
// earlier attempts of a re-run job. The runs are read first. Read after the pull requests, they could hold
// one that a second pull request started in between.
export async function fetchCiEvidence(
  get: GetJson,
  args: { repo: string; pr: number; headSha: string; headRef: string; repoId: number; defaultBranch: string; policy: RepoPolicy },
): Promise<CiEvidence> {
  const { repo, pr, headSha, headRef, repoId, defaultBranch, policy } = args;
  const runs = await countedListing(get, `/repos/${repo}/actions/runs?head_sha=${headSha}`, "workflow_runs", "workflow run", runOf);

  // The head filter matches nothing, with no error, when the branch name is not percent-encoded (C3).
  // That would read as "no other pull request", so this pull request has to be in the answer itself.
  const pulls = await plainListing(
    get,
    `/repos/${repo}/pulls?state=all&head=${repo.split("/")[0]}:${encodeURIComponent(headRef)}`,
    "pull request",
    (value) => {
      const pull = objectOf(value, "a pull request");
      const head = objectOf(pull.head, "a pull request's head");
      const headRepo = nullOr(head.repo, "a pull request's head repository", objectOf);
      const onHeadRef = textOf(head.ref, "a pull request's head branch") === headRef && headRepo !== null && positiveOf(headRepo.id, "a pull request's head repository") === repoId;
      return { id: positiveOf(pull.id, "a pull request's id"), number: positiveOf(pull.number, "a pull request's number"), onHeadRef };
    },
  );
  const onHeadRef = pulls.filter((pull) => pull.onHeadRef);
  if (!onHeadRef.some((pull) => pull.number === pr)) throw new Error("GitHub's pull request listing for the head branch left out the pull request under review");

  const events = await plainListing(get, `/repos/${repo}/issues/${pr}/events`, "issue event", (value) => {
    const event = objectOf(value, "an issue event");
    return { id: positiveOf(event.id, "an issue event's id"), event: textOf(event.event, "an issue event's name") };
  });

  const ci: CiEvidence = {
    repoId,
    defaultBranch,
    prNumber: pr,
    headSha,
    headRef,
    runs,
    jobs: [],
    checkRuns: [],
    otherPullsOnHeadRef: onHeadRef.filter((pull) => pull.number !== pr).length,
    baseRefChanged: events.some((event) => BASE_CHANGE_EVENTS.has(event.event)),
  };
  for (const workflowPath of [policy.ciWorkflowPath, ...extraWorkflowPaths(policy)]) {
    for (const runId of boundRunIds(ci, workflowPath).ids) {
      ci.jobs.push(...(await countedListing(get, `/repos/${repo}/actions/runs/${runId}/jobs?filter=all`, "jobs", "job", (value) => jobOf(value, runId))));
    }
  }
  ci.checkRuns = await countedListing(get, `/repos/${repo}/commits/${headSha}/check-runs?filter=all`, "check_runs", "check-run", (value) =>
    checkRunOf(value, headSha),
  );
  return ci;
}

// #146: told by the bot's user id and account type, never its login, which can be changed. A dismissed
// review counts. If it did not, anyone who can dismiss one could have the same commit reviewed again
// until a run approved it. A failed read, or a listing that cannot be read whole, is an error.
async function appReviewExists(get: GetJson, args: { repo: string; pr: number; botUserId: number; headSha: string }): Promise<boolean> {
  const { repo, pr, botUserId, headSha } = args;
  // No account has such an id, so every review would read as someone else's.
  if (!Number.isSafeInteger(botUserId) || botUserId < 1) throw new Error("the App's bot user id must be a positive whole number");
  const reviews = await plainListing(get, `/repos/${repo}/pulls/${pr}/reviews`, "review", (value) => {
    const review = objectOf(value, "a review");
    const user = nullOr(review.user, "a review's author", objectOf);
    const author = user === null ? null : { id: positiveOf(user.id, "a review's author"), type: textOf(user.type, "a review's author") };
    return {
      id: positiveOf(review.id, "a review's id"),
      byApp: author !== null && author.id === botUserId && author.type === "Bot",
      commitId: nullOr(review.commit_id, "a review's commit", textOf),
    };
  });
  return reviews.some((review) => review.byApp && review.commitId === headSha);
}

const LINKED_ISSUE_UNREADABLE =
  "a linked issue or its comments could not be read, so the review would not see what the change has to do; nothing was posted";

const contentsPath = (repo: string, path: string, ref: string) =>
  `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`;

// Requests with one installation token, minted on first use.
class GitHubRequests {
  private token: InstallationToken | null = null;

  constructor(
    private readonly minter: TokenMinter,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  protected async request(
    method: "GET" | "POST",
    path: string,
    accept: string,
    { body, redirect = "error" }: { body?: unknown; redirect?: "error" | "manual" } = {},
  ): Promise<Response> {
    if (this.token === null) this.token = await this.minter.mint();
    const headers = { ...githubHeaders(`Bearer ${this.token.token}`), Accept: accept };
    return this.fetchImpl(`${GITHUB_API}${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A10.6, extended here: every request carries the installation token, so it fails closed on
      // any redirect (same reasoning as app-auth.ts's JWT- and token-bearing calls) rather than
      // risking the Authorization header on a redirect target this tool never chose. "manual" follows
      // none either. It hands the caller the 3xx itself.
      redirect,
    });
  }

  protected async json<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const response = await this.request(method, path, "application/vnd.github+json", { body });
    if (!response.ok) throw new Error(await describeFailure(method, path, response));
    return (await response.json()) as T;
  }
}

// GitHub finds a repository whatever the letter case it is asked in. Its own spelling is what phase A
// compares, so a config that spells it otherwise would have every review of it refused, after a model run
// was counted.
export class RepoNameError extends Error {}

// What the hub reads to choose what to review (#146). Of the text an author can choose it uses only
// names, of branches, workflow files, jobs and checks, and it hands on none of them but the base branch's.
// Anything it cannot read is an error, never a fact, so a failed read ends as a pull request not reviewed.
export class CandidateReader extends GitHubRequests {
  private readonly repo: string;

  // The minter's token only has to read. The hub mints it with the read profile.
  constructor(options: { repo: string; minter: TokenMinter; fetchImpl?: typeof fetch }) {
    super(options.minter, options.fetchImpl);
    if (parseRepo(options.repo) === null) throw new Error("the repository must be given as owner/name");
    this.repo = options.repo;
  }

  private readonly get: GetJson = (path) => this.json("GET", path);

  private async repository() {
    const data = objectOf(await this.get(`/repos/${this.repo}`), "the repository");
    if (textOf(data.full_name, "the repository's name") !== this.repo) throw new RepoNameError("GitHub spells the repository's name otherwise than the hub config does");
    return repositoryFacts(data);
  }

  async defaultBranch(): Promise<string> {
    return (await this.repository()).defaultBranch;
  }

  // The open pull requests into that branch, oldest first, so that a daily cap leaves out the newest. The
  // base is compared here and not with GitHub's own filter, which answers a branch name it does not
  // understand with an empty list and no error.
  async listOpenPulls(defaultBranch: string): Promise<number[]> {
    const pulls = await plainListing(this.get, `/repos/${this.repo}/pulls?state=open&sort=created&direction=asc`, "open pull request", (value) => {
      const pull = objectOf(value, "a pull request");
      const base = objectOf(pull.base, "a pull request's base");
      return { id: positiveOf(pull.id, "a pull request's id"), number: positiveOf(pull.number, "a pull request's number"), baseRef: textOf(base.ref, "a pull request's base") };
    });
    return pulls.filter((pull) => pull.baseRef === defaultBranch).map((pull) => pull.number).sort((a, b) => a - b);
  }

  // CI is bound and combined by the functions phase B's verification uses, so what counts as passed here is
  // what counts there. CI and the reviews are left unread for a pull request decideCandidate() skips before
  // it looks at them: a fork's CI cannot be bound, and asking would turn its skip into a failed read.
  async facts(pr: number, policy: RepoPolicy, botUserId: number): Promise<Omit<CandidateFacts, "recordedRefusal" | "capReached">> {
    const { repo } = this;
    const { repoId, defaultBranch } = await this.repository();
    const pull = objectOf(await this.get(`/repos/${repo}/pulls/${pr}`), "a pull request");
    const head = objectOf(pull.head, "a pull request's head");
    const headRepo = nullOr(head.repo, "a pull request's head repository", objectOf);
    const headSha = textOf(head.sha, "a pull request's head commit");
    if (!SHA_RE.test(headSha)) throw unreadable("a pull request's head commit");
    if (typeof pull.draft !== "boolean") throw unreadable("a pull request's draft state");
    const known = {
      state: textOf(pull.state, "a pull request's state"),
      draft: pull.draft,
      baseRef: textOf(objectOf(pull.base, "a pull request's base").ref, "a pull request's base"),
      defaultBranch,
      headRepoId: headRepo === null ? null : positiveOf(headRepo.id, "a pull request's head repository"),
      repoId,
      headSha,
    };
    if (known.state !== "open" || known.draft || known.baseRef !== defaultBranch || known.headRepoId !== repoId) {
      return { ...known, ci: { failed: [], incomplete: ["CI was not read"] }, appReviewedHead: false };
    }
    const headRef = textOf(head.ref, "a pull request's head branch");
    const evidence = await fetchCiEvidence(this.get, { repo, pr, headSha, headRef, repoId, defaultBranch, policy });
    return { ...known, ci: bindRequiredChecks(evidence, policy), appReviewedHead: await appReviewExists(this.get, { repo, pr, botUserId, headSha }) };
  }
}

export class GitHubClient extends GitHubRequests implements PrSource, ReviewPoster {
  // R11-2: the base this review was pinned to at snapshot time. currentHeadSha() re-checks these
  // alongside the head SHA, immediately before posting: minutes can pass between the model run and
  // the post, and retargeting a pull request to another base needs no new commit, so a head-only
  // check let an approval computed against the old base's diff post pinned to a commit whose actual
  // base had already changed.
  private baseline: { baseRef: string; baseSha: string; changedFiles: number | undefined; isPublic: boolean; isOpen: boolean } | null = null;

  // The policy names every path read at the base commit: the repository's own CI workflow (#318), the
  // per-check workflows beside it (#349), its project standards and its living documents (#146). Each
  // is checked here as well as in the policy loader, since it goes into a contents-API URL fetched
  // with the installation token. harnessStandards is the reviewer's own (standards.ts) and is passed
  // through, never fetched.
  constructor(
    private readonly options: {
      repo: string;
      pr: number;
      minter: TokenMinter;
      policy: RepoPolicy;
      harnessStandards: readonly FileText[];
      fetchImpl?: typeof fetch;
    },
  ) {
    super(options.minter, options.fetchImpl);
    if (parseRepo(options.repo) === null) throw new Error("the repository must be given as owner/name");
    if (!Number.isInteger(options.pr) || options.pr < 1) throw new Error("the pull request number must be a positive integer");
    const pathProblem = policyPathsProblem(options.policy);
    if (pathProblem !== null) throw new Error(`in the policy, ${pathProblem}`);
  }

  private async rawOrNull(path: string): Promise<string | null> {
    const response = await this.request("GET", path, "application/vnd.github.raw+json");
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(await describeFailure("GET", path, response));
    return response.text();
  }

  async snapshot(): Promise<PrSnapshot> {
    const { repo, pr, policy } = this.options;
    const pull = await this.json<PullData>("GET", `/repos/${repo}/pulls/${pr}`);
    const headSha = pull.head?.sha;
    const baseSha = pull.base?.sha;
    if (typeof headSha !== "string" || !SHA_RE.test(headSha) || typeof baseSha !== "string" || !SHA_RE.test(baseSha)) {
      throw new Error("GitHub returned a pull request without valid base and head SHAs");
    }
    const headRef = pull.head?.ref;
    if (typeof headRef !== "string" || headRef === "") throw new Error("GitHub returned a pull request without a head branch");
    const { repoId, isPublic, defaultBranch } = repositoryFacts(await this.json("GET", `/repos/${repo}`));
    if (pull.head?.repo?.full_name !== repo || pull.head.repo.id !== repoId) {
      throw new RefusalError("the pull request comes from a fork or a deleted repository; this tool reviews branches of the repository itself");
    }
    if (pull.base?.ref !== defaultBranch) {
      throw new RefusalError("the pull request does not target the repository's default branch; this tool reviews pull requests into it only");
    }
    // R11-2: recorded once the base has passed the default-branch check, so currentHeadSha() has
    // something to compare a later read against.
    this.baseline = { baseRef: defaultBranch, baseSha, changedFiles: pull.changed_files, isPublic, isOpen: pull.state === "open" };

    // A11.2 (1/2): pinned to these exact commits via compare, not the pull request's own moving
    // diff view. A 406 is GitHub's answer for a diff it will not render, a fact about the pull request
    // that a review can report. Any other failure says nothing about it, so it is an error like every
    // other failed read, and an outage is never reported as a missing diff.
    const diffPath = `/repos/${repo}/compare/${baseSha}...${headSha}`;
    const diffResponse = await this.request("GET", diffPath, "application/vnd.github.diff");
    if (!diffResponse.ok && diffResponse.status !== 406) throw new Error(await describeFailure("GET", diffPath, diffResponse));
    const diff = diffResponse.ok ? await diffResponse.text() : null;

    const listing: ListedFile[] = [];
    const removed = new Set<string>();
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const files = await this.json<FileData[]>("GET", `/repos/${repo}/pulls/${pr}/files?per_page=${PER_PAGE}&page=${page}`);
      for (const file of files) {
        const names = typeof file.previous_filename === "string" ? [file.filename, file.previous_filename] : [file.filename];
        listing.push({ names, added: file.additions, deleted: file.deletions, removed: file.status === "removed" });
        if (file.status === "removed") removed.add(file.filename);
      }
      if (files.length < PER_PAGE) break;
    }
    const changedFiles = listing.flatMap((file) => file.names);
    // GitHub reports the true number of changed files beside a listing capped at 3,000. A listing
    // short of that count left files unseen, and one of them could be a workflow edit or an uncovered
    // .ps1, so the review may reject on what it saw but may not approve.
    const changedFilesComplete = Number.isInteger(pull.changed_files) && listing.length === pull.changed_files;

    // The first page of commits only: messages are context, and a pull request with more than a
    // hundred commits is reviewed on its diff.
    const commits = await this.json<Array<{ commit?: { message?: string } }>>("GET", `/repos/${repo}/pulls/${pr}/commits?per_page=${PER_PAGE}`);
    const commitMessages = commits.map((c) => c.commit?.message ?? "").filter((message) => message !== "");

    // A11.2 (2/2): a push away and back between the first read above and here would leave the diff
    // and file listing pinned to a commit GitHub no longer calls this pull request's head. Refusing
    // here does not close that window (a push after this point, before the eventual post, is still
    // possible; pipeline.ts's own re-check at post time narrows that one), but it catches a push
    // that happened during the listing itself.
    const recheck = await this.json<PullData>("GET", `/repos/${repo}/pulls/${pr}`);
    if (recheck.head?.sha !== headSha || recheck.changed_files !== pull.changed_files) {
      throw new RefusalError("the pull request changed while this review was reading it; nothing was posted, so run the review again");
    }

    const readAtHead = shareReads((path) => this.rawOrNull(contentsPath(repo, path, headSha)));
    const candidates: FileText[] = [];
    const beyondFetchCap: string[] = [];
    let fetches = 0;
    for (const path of changedFiles) {
      if (removed.has(path)) continue;
      if (fetches >= MAX_HEAD_FILE_FETCHES) {
        beyondFetchCap.push(path);
        continue;
      }
      fetches++;
      const content = await readAtHead(path);
      if (content !== null) candidates.push({ path, content });
    }
    const { headFiles, omittedFiles } = selectHeadFiles(candidates);

    // A 404 on the issue skips it, because the number may name nothing. So do the 410 of a deleted one and
    // the 301 of one moved to another repository, which would otherwise fail every review of this pull
    // request. The redirect is not followed: the token is for this repository alone. A 403 does not say that, so it
    // refuses rather than reviewing without a requirement that may exist. So does a 403 or 404 on the
    // comments of an issue just read, since the repository owner's rulings are in them.
    const linkedIssues: IssueText[] = [];
    for (const number of linkedIssueNumbers(pull.body ?? "")) {
      const response = await this.request("GET", `/repos/${repo}/issues/${number}`, "application/vnd.github+json", { redirect: "manual" });
      if (response.status === 301 || response.status === 404 || response.status === 410) continue;
      if (response.status === 403) throw new RefusalError(LINKED_ISSUE_UNREADABLE, "issue-forbidden");
      if (!response.ok) throw new Error(await describeFailure("GET", `/repos/${repo}/issues/${number}`, response));
      const issue = (await response.json()) as { title?: string; body?: string | null; pull_request?: unknown };
      if (issue.pull_request !== undefined) continue;
      const commentsPath = `/repos/${repo}/issues/${number}/comments?per_page=${PER_PAGE}`;
      const commentsResponse = await this.request("GET", commentsPath, "application/vnd.github+json");
      if (commentsResponse.status === 403 || commentsResponse.status === 404) throw new RefusalError(LINKED_ISSUE_UNREADABLE, "issue-forbidden");
      if (!commentsResponse.ok) throw new Error(await describeFailure("GET", commentsPath, commentsResponse));
      const comments = (await commentsResponse.json()) as Array<{ author_association?: string; created_at?: string; body?: string | null }>;
      const ownerComments = comments
        .filter((comment) => comment.author_association === "OWNER")
        .map((comment) => `--- comment by the repository owner, ${comment.created_at ?? "undated"}\n${comment.body ?? ""}`);
      linkedIssues.push({ number, title: issue.title ?? "", body: [issue.body ?? "", ...ownerComments].join("\n\n") });
    }

    const readAtBase = shareReads((path) => this.rawOrNull(contentsPath(repo, path, baseSha)));
    const policyDocs = await readPolicyDocs(policy, readAtBase);
    const workflowText = await readAtBase(policy.ciWorkflowPath);
    const extraWorkflowTexts: Record<string, string | null> = {};
    for (const path of extraWorkflowPaths(policy)) extraWorkflowTexts[path] = await readAtBase(path);
    const ciPinProblems = await collectSidePinProblems(policy, { base: readAtBase, head: readAtHead });

    const ci = await fetchCiEvidence((path) => this.json<unknown>("GET", path), { repo, pr, headSha, headRef, repoId, defaultBranch, policy });

    return {
      repo,
      number: pr,
      title: pull.title ?? "",
      body: pull.body ?? "",
      baseSha,
      headSha,
      isOpen: pull.state === "open",
      diff,
      changedFiles,
      changedFilesComplete,
      uncoveredDiffPaths: uncoveredDiffPaths(diff, listing),
      commitMessages,
      headFiles,
      omittedFiles: [...omittedFiles, ...beyondFetchCap],
      linkedIssues,
      harnessStandards: [...this.options.harnessStandards],
      ...policyDocs,
      repoId,
      isPublic,
      headRef,
      defaultBranch,
      workflowText,
      extraWorkflowTexts,
      ciPinProblems,
      ci,
    };
  }

  async currentHeadSha(): Promise<string> {
    const pull = await this.json<PullData>("GET", `/repos/${this.options.repo}/pulls/${this.options.pr}`);
    if (this.baseline !== null) {
      // R11-2: a pull request retargeted to a different base, or whose base moved, between the
      // snapshot and this call (called immediately before posting) means the diff the model saw is
      // no longer this pull request's diff against its actual base.
      if (
        pull.base?.ref !== this.baseline.baseRef ||
        pull.base?.sha !== this.baseline.baseSha ||
        pull.changed_files !== this.baseline.changedFiles
      ) {
        throw new RefusalError("the pull request's base changed after it was reviewed; nothing was posted, so run the review again", "base-changed");
      }
      // #146: only a public repository's review is checked against the operator's term list, so one made
      // public since would get a review nothing checked. Its visibility comes with this same answer. A
      // change after it, while the post is on its way, is not seen.
      if (pull.base?.repo?.private !== !this.baseline.isPublic) {
        throw new RefusalError("the repository's visibility changed after it was read, or GitHub did not say; nothing was posted, so run the review again", "visibility-changed");
      }
      // #146: the snapshot's isOpen is as old as its first request. A pull request that was already closed
      // then is runReview()'s decision, since a COMMENT may still go to one.
      if (this.baseline.isOpen && pull.state !== "open") {
        throw new RefusalError("the pull request was closed or merged after it was read; nothing was posted", "not-open");
      }
    }
    return pull.head?.sha ?? "";
  }

  async appReviewExistsOnHead(botUserId: number, headSha: string): Promise<boolean> {
    return appReviewExists((path) => this.json("GET", path), { repo: this.options.repo, pr: this.options.pr, botUserId, headSha });
  }

  // Sent once and never again, whatever comes back. GitHub may have kept a review whose answer was lost,
  // and the next run finds it through appReviewExistsOnHead().
  async postReview(input: { commitId: string; event: ReviewEvent; body: string; botUserId: number }): Promise<PostedReview> {
    const data = await this.json<{ id?: unknown; html_url?: unknown; commit_id?: unknown; state?: unknown; user?: { id?: unknown } | null }>(
      "POST",
      `/repos/${this.options.repo}/pulls/${this.options.pr}/reviews`,
      { commit_id: input.commitId, event: input.event, body: input.body },
    );
    // A11.4: a 2xx with a missing or mismatched shape read as posted before this check (id and
    // html_url undefined, and Task 14 would then read a review with no real id). The response's own
    // commit_id and state are compared against what was requested rather than trusted to match.
    const problems: string[] = [];
    if (!Number.isInteger(data.id)) problems.push("carried no integer id");
    if (typeof data.html_url !== "string") problems.push("carried no html_url");
    if (data.commit_id !== input.commitId) problems.push("names a different commit than the one posted");
    if (!Number.isInteger(data.user?.id)) problems.push("carried no author id");
    if (data.state !== EXPECTED_REVIEW_STATE[input.event]) problems.push("names a different state than the event that was posted");
    if (problems.length > 0) {
      // R11-3: GitHub already accepted this POST (a 2xx) by the time any check above can run, so a
      // validation failure here means a review now exists that this run cannot fully describe, not
      // that nothing happened. A blind retry would double-post. The id and html_url are named
      // whenever the response carried something recognisable as one, so the operator can find and
      // dismiss the review by hand instead of guessing from a bare validation error; the top-level
      // handler prints this message through the same control-character strip as every other error
      // (cli.ts), so nothing further is sanitized here.
      const id = Number.isInteger(data.id) ? String(data.id) : "unknown";
      const url = typeof data.html_url === "string" ? data.html_url : "unknown";
      throw new Error(
        `GitHub accepted this review post, but its response is invalid (${problems.join("; ")}). ` +
          `A review may already exist on this pull request (id=${id}, url=${url}); check it before running this again.`,
      );
    }
    // #146: with a wrong id, appReviewExistsOnHead() never finds the App's own review, and every run would
    // post another. The answer to the first post is the first place that shows. An error and not a refusal,
    // because the review is there.
    if (data.user?.id !== input.botUserId) {
      throw new WrongBotUserError(
        "the review was posted, but by another account than the configured botUserId, so the bot user id in the hub config is wrong. Correct it and look at the pull request before running again " +
          `(id=${data.id}, url=${data.html_url})`,
      );
    }
    return { id: data.id as number, htmlUrl: data.html_url as string };
  }
}
