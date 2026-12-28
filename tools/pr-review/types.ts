// Shared contract for tools/pr-review. Every type and constant more than one file uses is defined
// here and nowhere else, so the files that consume them cannot disagree about a name or a shape.
// This is repository tooling, not core: nothing under install/ copies tools/ anywhere.

// The severity floor from #120's option-A ruling, which places it where
// account/claude/rules/bounded-review.md does ("Work has to be able to end"). A finding at one of
// these severities withholds approval; one below the floor is displayed and never does.
export const LOAD_BEARING_SEVERITIES = ["correctness", "security", "fails-open"] as const;
export const BELOW_FLOOR_SEVERITIES = ["comment-accuracy", "stale-citation", "naming", "coverage-gap", "other"] as const;
export const CONFIDENCES = ["high", "medium", "low"] as const;

export type Severity = (typeof LOAD_BEARING_SEVERITIES)[number] | (typeof BELOW_FLOOR_SEVERITIES)[number];
export type Confidence = (typeof CONFIDENCES)[number];

export interface Finding {
  severity: Severity;
  confidence: Confidence;
  path: string;
  title: string;
  detail: string;
}

export interface ObservedInstruction {
  path: string;
  excerpt: string;
}

export interface ReviewerOutput {
  summary: string;
  findings: Finding[];
  observed_instructions: ObservedInstruction[];
}

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

export interface Verification {
  state: "passed" | "failed" | "incomplete";
  reasons: string[];
}

export interface CheckRun {
  id: number;
  name: string;
  appSlug: string;
  status: string;
  conclusion: string | null;
}

// #146: one GitHub Actions run on the head commit. pullRequests is what GitHub lists now, which is not
// necessarily the pull request that started the run.
export interface WorkflowRunRecord {
  id: number;
  event: string;
  path: string;
  headSha: string;
  // Empty when GitHub names none.
  headBranch: string;
  // Null when the head repository was deleted.
  headRepositoryId: number | null;
  // UTC, in the one form that sorts as text: 2026-12-25T01:40:13Z.
  createdAt: string;
  runAttempt: number;
  // "completed" once every job of the latest attempt has ended. Empty when GitHub gives none.
  status: string;
  pullRequests: Array<{ number: number; baseRef: string }>;
}

// One job of one attempt of a run. checkRunId is the check run the job reports as.
export interface JobRecord {
  id: number;
  runId: number;
  runAttempt: number;
  checkRunId: number;
  name: string;
  status: string;
  conclusion: string | null;
  // Null when GitHub names no runner.
  runnerId: number | null;
  stepCount: number;
}

// Everything check-binding.ts decides from. jobs holds the jobs of the runs that bind, and no others.
export interface CiEvidence {
  repoId: number;
  defaultBranch: string;
  prNumber: number;
  headSha: string;
  // The pull request's author chose it, so it is untrusted text.
  headRef: string;
  runs: WorkflowRunRecord[];
  jobs: JobRecord[];
  checkRuns: CheckRun[];
  // Pull requests other than this one, open or closed, from the same branch of the same repository.
  otherPullsOnHeadRef: number;
  // Whether this pull request ever had another base branch.
  baseRefChanged: boolean;
}

export interface IssueText {
  number: number;
  title: string;
  body: string;
}

export interface FileText {
  path: string;
  content: string;
}

export interface PrSnapshot {
  repo: string;
  number: number | null;
  title: string;
  body: string;
  baseSha: string;
  headSha: string;
  isOpen: boolean;
  diff: string | null;
  changedFiles: string[];
  // False when the source could not list every changed file (GitHub lists at most 3,000). A review
  // that did not see every file may reject on what it saw but never approves.
  changedFilesComplete: boolean;
  // The entries of changedFiles the diff does not show whole, by its own lines and by the line counts and
  // status in the changed-file listing (diff-coverage.ts), all of them when the diff is null. The reviewer was
  // not shown all of these changes. An empty list does not prove it was shown every other one: a binary
  // file's section carries no content. The opening comment of diff-coverage.ts has the full list.
  uncoveredDiffPaths: string[];
  commitMessages: string[];
  headFiles: FileText[];
  omittedFiles: string[];
  linkedIssues: IssueText[];
  // The reviewer's own standards (standards.ts), handed to the source by its caller and never read
  // from the reviewed repository.
  harnessStandards: FileText[];
  // The policy's projectStandards, read at the pull request's BASE commit, so a pull request that
  // edits one cannot change the standard it is reviewed against. A source refuses when one is
  // missing or blank there.
  projectStandards: FileText[];
  // The policy's livingDocs, read at the BASE commit too. These are not a standard the change is
  // held to: they are claims about the project's current state (#217), rendered under their own
  // label in the prompt so the reviewer checks them rather than obeys them.
  livingDocs: FileText[];
  // The livingDocs paths that are missing or blank at the BASE commit.
  missingLivingDocs: string[];
  repoId: number;
  isPublic: boolean;
  // The head branch's name. The pull request's author chose it, so it is untrusted text.
  headRef: string;
  defaultBranch: string;
  workflowText: string | null;
  // #349: every per-check workflow other than ciWorkflowPath, read at the BASE commit and keyed by
  // path, null where the path is absent there. A path missing from this object reads as never read.
  extraWorkflowTexts?: Record<string, string | null>;
  // What ci-pins.ts found in those workflows and the local files they call, at the base and at the
  // head commit. Code-authored, never repository text. An empty list means every reference the scan
  // reads is pinned. It does not prove that CI runs only fixed content: a Dockerfile's base image, what
  // a run line downloads and a file that only the merge of the two commits has are among what the scan
  // does not see (the full list is in ci-pins.ts).
  ciPinProblems: string[];
  ci: CiEvidence;
}

export interface PrSource {
  snapshot(): Promise<PrSnapshot>;
}

export interface PostedReview {
  id: number;
  htmlUrl: string;
}

export interface ReviewPoster {
  currentHeadSha(): Promise<string>;
  // Whether the App, by its bot user id, already has a review on that commit, whatever its event and
  // whether or not it was dismissed since. Throws when the reviews cannot all be read.
  appReviewExistsOnHead(botUserId: number, headSha: string): Promise<boolean>;
  // Throws when the review was posted under another account than botUserId.
  postReview(input: { commitId: string; event: ReviewEvent; body: string; botUserId: number }): Promise<PostedReview>;
}

export interface PromptPair {
  systemPrompt: string;
  userPrompt: string;
}

// `reason` may be rendered into the public body. A live runner writes it in code. One read from a
// model-run artifact is untrusted text (model-run.ts), so runReview() scans it like the model's words.
// `diagnostic` is for the operator's console only and is never rendered.
export type RunnerResult =
  | { ok: true; output: unknown; model: string; tools: string[] }
  | { ok: false; reason: string; diagnostic?: string };

export interface ReviewerRunner {
  run(prompt: PromptPair): Promise<RunnerResult>;
}

export interface InstallationToken {
  token: string;
  expiresAt: string;
}

export interface TokenMinter {
  mint(): Promise<InstallationToken>;
}


// #318: a required check is keyed on name and app together: a run with the right name from any other
// app does not count.
export interface RequiredCheck {
  name: string;
  appSlug: string;
  // #349: the workflow whose job this check must match at the base commit, when it is not the
  // policy's ciWorkflowPath. Never set on a CODE_SCANNING_APP_SLUG check, which has no workflow.
  workflowPath?: string;
}

// #349: the app GitHub reports for the CodeQL check of code scanning's default setup, read from the
// `app.slug` of a live check run on 2026-11-13 (app id 57789, name GitHub Advanced Security). Its
// configuration lives in the repository's settings, not in any
// file a pull request can edit, so a check from it is verified by name and app on the head commit
// alone. A run from this app never satisfies a check keyed to any other app.
export const CODE_SCANNING_APP_SLUG = "github-advanced-security";

// #146: one repository's entry in the operator's hub config (hub-config.ts), the only place a
// policy comes from. tools/pr-review/README.md, "The hub config", says which fields take effect
// today and which are only validated.
export interface RepoPolicy {
  readonly repo: string;
  // The key in HubConfig.apps of the App that reviews this repository.
  readonly app: string;
  // Anything but the literal "post" limits every review to COMMENT (pipeline.ts).
  readonly mode: "comment-only" | "post";
  readonly mergeGuard: "off" | "on";
  readonly ciWorkflowPath: string;
  readonly requiredChecks: readonly RequiredCheck[];
  // Whether CI's Pester coverage of changed PowerShell files is checked. verdict.ts skips that rule
  // only on a literal false.
  readonly powershellSuiteCoverage: boolean;
  // #349: repository-relative paths an edit to which withholds approval, on top of the fixed set in
  // verdict.ts. An entry ending in "/" is a directory prefix. Any other covers that exact path and
  // everything under it. It can only add: nothing here removes a path from the fixed set.
  readonly cannotVouchAdd: readonly string[];
  // Repository-relative files read at the base commit (PrSnapshot.livingDocs, .projectStandards).
  readonly livingDocs: readonly string[];
  readonly projectStandards: readonly string[];
  readonly docsVerdictLine: boolean;
  // At most MAX_DIFF_BYTES, which it can only lower.
  readonly maxDiffBytes: number;
  readonly dailyModelRuns: number;
}

// #146: a GitHub App the hub reviews as. The two references name secrets in 1Password and hold none.
export interface AppConfig {
  readonly appIdRef: string;
  readonly keyRef: string;
  readonly botUserId: number;
}

export interface HubConfig {
  readonly version: 1;
  readonly harness: { readonly repo: string; readonly pin: string };
  readonly pollSeconds: number;
  readonly apps: Readonly<Record<string, AppConfig>>;
  readonly modelCredentialRef: string;
  readonly identityRef: string;
  readonly publicScanRef: string;
  readonly guardReadAccount: string;
  readonly repos: readonly RepoPolicy[];
}

// #146: the phase B refusals that would come out the same on every rerun of one head, so the hub
// store records them and the model does not run on that head again.
export const DETERMINISTIC_REFUSAL_CODES = ["identity-hit", "public-scan-hit", "provenance-form"] as const;
export type DeterministicRefusalCode = (typeof DETERMINISTIC_REFUSAL_CODES)[number];

// #146: why a review was refused, as a fixed code, so the hub can report and store the reason without
// any text a pull request or a model wrote.
export const REFUSAL_CODES = [
  ...DETERMINISTIC_REFUSAL_CODES,
  "public-scan-unavailable",
  "not-open",
  "head-moved",
  "base-changed",
  "visibility-changed",
  "already-reviewed",
  "artifact-mismatch",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

// #146: every code a phase can print, those of a thrown RefusalError included. The hub passes on no code
// that is not in it. RefusalError takes no other, and a test holds the list to the codes the reviewer throws.
export const PHASE_REFUSAL_CODES = [
  ...REFUSAL_CODES,
  "refused",
  "working-directory",
  "verbose-fetch",
  "out-path",
  "child-input",
  "identity",
  "tool-dirty",
  "cli-version",
  "project-standards",
  "issue-forbidden",
  "expect-head",
  "wrong-repo",
  "artifact-invalid",
] as const;
export type PhaseRefusalCode = (typeof PHASE_REFUSAL_CODES)[number];

// Size caps. Each bounds what an attacker-sized pull request can make one review cost.
// MAX_DIFF_BYTES: larger diffs get COMMENT without a model run. Round one of #98, the largest
// acceptance case, is 41,893 bytes.
export const MAX_DIFF_BYTES = 600_000;
// Post-change file content gives the reviewer context the diff's three lines do not. 128 KB
// (raised from 60 KB, #156) lets the installer scripts, which run 72 to 85 KB, reach the model
// whole. The 250 KB total below still bounds what one review can cost.
export const MAX_HEAD_FILE_BYTES = 128_000;
export const MAX_HEAD_FILES_TOTAL_BYTES = 250_000;
// A description can name any number of issues. #131, the most in the retro set, closes three.
export const MAX_LINKED_ISSUES = 3;
// Bounds contents-API calls for changed files per review. Files beyond it are listed as omitted.
export const MAX_HEAD_FILE_FETCHES = 50;

// Thrown for every refusal (a review that will not run, will not post, will not merge). The CLI
// entry point catches this by type and maps it to exit code 2, distinct from an uncaught defect.
// #146: code is fixed text for a caller that must not repeat the message, such as a phase's status line.
export class RefusalError extends Error {
  constructor(
    message: string,
    readonly code: PhaseRefusalCode = "refused",
  ) {
    super(message);
    this.name = "RefusalError";
  }
}

// A review went up, and GitHub names another author than the configured botUserId. Not a refusal, because
// the review is there. It has a code of its own, which phase B prints, because with a wrong id every later
// post is a second review too, and the hub has to stop on it.
export const WRONG_BOT_USER = "wrong-bot-user-id";
export class WrongBotUserError extends Error {}

// The four items below are hoisted here because the plan defined each one twice, identically, in
// files this task does not own (findings.ts/render.ts for the two Sets below; verdict.ts/render.ts
// for LOAD_BEARING_SET; render.ts/github.ts for SHA_RE; app-auth.ts/github.ts for the owner/name
// check that parseRepo replaces). Every later task imports the single copy here instead of
// redefining it, so the two sites cannot drift apart the way the plan's duplicates already had not.

// Every severity the schema accepts, load-bearing or not. Same membership as the enum
// FINDINGS_JSON_SCHEMA declares.
export const SEVERITY_SET: ReadonlySet<string> = new Set([...LOAD_BEARING_SEVERITIES, ...BELOW_FLOOR_SEVERITIES]);
export const CONFIDENCE_SET: ReadonlySet<string> = new Set(CONFIDENCES);
// Just the floor: a finding at one of these severities is the one case that withholds approval.
export const LOAD_BEARING_SET: ReadonlySet<string> = new Set(LOAD_BEARING_SEVERITIES);

// A full, lowercase, 40-character git commit SHA. Used to validate both the head commit a review
// is posted against and check-run commit references.
export const SHA_RE = /^[0-9a-f]{40}$/;

// #120's plan D5 list (docs/superpowers/plans/2026-09-11-pr-review-app.md) exactly: C0 controls
// other than tab and newline, DEL, the Arabic letter mark, zero-width and directional marks, line
// and paragraph separators, the bidirectional overrides and isolates, invisible operators, and the
// byte-order mark. Not every character that can make displayed text differ from its bytes: other
// confusables (soft hyphen, Mongolian vowel separator, variation selectors, tag characters) are a
// known gap the plan does not close here, tracked outside this task rather than widened on sight.
// Hoisted here (#217 repair) because docs-verdict.ts needs the same strip before its tail check:
// a tail made only of these characters must not read as a filled-in verdict.
export const UNSAFE_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

const REPO_PART_RE = /^[A-Za-z0-9._-]+$/;

// Validates a GitHub "owner/name" repository identifier and splits it. Returns null for anything
// that is not exactly two REPO_PART_RE segments, or where either segment is "." or "..": both
// characters are inside REPO_PART_RE's class, so they need a check of their own.
export function parseRepo(repo: string): { owner: string; name: string } | null {
  const parts = repo.split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts as [string, string];
  if (!REPO_PART_RE.test(owner) || !REPO_PART_RE.test(name)) return null;
  if (owner === "." || owner === ".." || name === "." || name === "..") return null;
  return { owner, name };
}
