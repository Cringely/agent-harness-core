// The only producer of a review event. computeEvent reads three things: whether the reviewer's
// output validated, the severities of its findings, and the verification state. It never reads
// a summary, title or detail, which is what keeps any sentence inside a pull request from
// becoming the verdict (#120). test/pr-review-verdict.test.ts pins that at runtime, since bun
// does not type-check and the signature alone enforces nothing.
//
// computeVerification stands in for "the reviewer actually executed the project's verification"
// in #120's ruling. The reviewing model has no tools and cannot run anything, and running the pull
// request's tests locally would execute its code as the operator while the App key is readable. So
// verification is what CI reported for the exact head commit, discounted wherever CI cannot vouch.
//
// #318: which checks are required, and which workflow is read at the base commit, come from the
// reviewed repository's own RepoPolicy (hub-config.ts), never from this repository's. #349 lets a
// check read its own workflow, exempts the code-scanning app's check from having one, and lets a
// repository add cannot-vouch paths. #146: which check runs count is check-binding.ts's decision.

import { bindRequiredChecks } from "./check-binding";
import {
  CODE_SCANNING_APP_SLUG,
  LOAD_BEARING_SET,
  SEVERITY_SET,
  type CiEvidence,
  type PrSnapshot,
  type RepoPolicy,
  type ReviewEvent,
  type Severity,
  type Verification,
} from "./types";

// The fixed floor (#146): what no pull request may both change and be approved on its own CI. No policy
// can take anything off it. .github/ holds the CI definitions and CODEOWNERS, .claude/ the settings and
// hooks that bind the agents working in the repository.
export const FIXED_FLOOR_PREFIXES: readonly string[] = [".github/", ".claude/"];
// The secret scan reads these from the base commit, but a change to either still alters what the next
// scan allows.
export const FIXED_FLOOR_FILES: readonly string[] = [".gitleaks.toml", ".gitleaksignore"];
// A policy's own additions to the floor. The first two are what the reviewer holds every later change to.
const POLICY_PATH_LISTS = ["projectStandards", "livingDocs", "cannotVouchAdd"] as const;

// Suites on a `run:` line only (#90). Counting a suite named only in a comment would report
// coverage that does not exist. Every suite in this workflow currently sits on a `run:` line, so
// this function only matters the day a suite is added without one. It still reads that one as
// uncovered rather than trusting a comment that names it.
export function ciCoveredPesterSuites(workflowText: string): Set<string> {
  const covered = new Set<string>();
  for (const line of workflowText.split(/\r?\n/)) {
    const match = /^\s*run:\s*pwsh\s+-NoProfile\s+-File\s+(\S+\.Tests\.ps1)\s*$/.exec(line);
    if (match) covered.add(match[1]!);
  }
  return covered;
}

// A shared module with no sibling suite of its own, but dot-sourced by suites that do run in CI.
// The sibling-name guess below has no suite to guess for a file like this, so it read every
// change to it as uncovered even while other suites exercised the change (#152). Declared
// explicitly rather than inferred, since nothing about the module's own name names its suites.
// install/AccountShared.ps1: confirmed at this writing dot-sourced by both listed suites
// (install/Export-Account.Tests.ps1, install/Install-Account.Tests.ps1).
// account/claude/hooks/*.ps1: the four hooks install/Account-Hooks.Tests.ps1 exercises (#207
// put that suite on a run line in CI). Same shape as AccountShared.ps1, one declared suite
// each rather than a directory-prefix rule, since the map already matches this way and a
// prefix match would be a second lookup mechanism for the same one-suite case.
const SHARED_MODULE_SUITES: ReadonlyMap<string, readonly string[]> = new Map([
  ["install/AccountShared.ps1", ["install/Export-Account.Tests.ps1", "install/Install-Account.Tests.ps1"]],
  // #310: both installers dot-source Deps.ps1 (layer dependency preflight), and both suites drive it.
  ["install/Deps.ps1", ["install/Install-Harness.Tests.ps1", "install/Install-Account.Tests.ps1"]],
  ["account/claude/hooks/Guard-SkillSize.ps1", ["install/Account-Hooks.Tests.ps1"]],
  ["account/claude/hooks/Lint-DocumentProse.ps1", ["install/Account-Hooks.Tests.ps1"]],
  ["account/claude/hooks/Scan-MemorySecrets.ps1", ["install/Account-Hooks.Tests.ps1"]],
  ["account/claude/hooks/Sync-MemoryToObsidian.ps1", ["install/Account-Hooks.Tests.ps1"]],
  // The prose-lint style generator: install/Account-Hooks.Tests.ps1 runs it in a sandbox and
  // requires every file it writes to match the committed copy under styles/Cringely/.
  ["account/claude/tools/prose-lint/Build-CringelyStyle.ps1", ["install/Account-Hooks.Tests.ps1"]],
]);

// A changed .ps1 counts as covered when its own sibling suite runs in CI, or, for a module
// declared in SHARED_MODULE_SUITES, when at least one of its declared suites does. Conservative
// on purpose: a comment-only edit to an uncovered file also lands here, which withholds an
// approval rather than granting one CI never earned.
export function uncoveredPowerShellFiles(changedFiles: readonly string[], workflowText: string): string[] {
  const covered = ciCoveredPesterSuites(workflowText);
  return changedFiles.filter((path) => {
    if (!/\.ps1$/i.test(path)) return false;
    const normalized = path.replace(/\.ps1$/i, ".ps1");
    const declared = SHARED_MODULE_SUITES.get(normalized);
    if (declared) return !declared.some((suite) => covered.has(suite));
    // Suite names are compared exact-case (m1): a changed file whose case differs from what
    // .github/workflows/test.yml names must not read as covered because a case-insensitive
    // rewrite happened to collide with the covered spelling. Only the extension itself is matched
    // case-insensitively, since that is the part `/\.ps1$/i` above already treats that way.
    const suite = /\.Tests\.ps1$/.test(path) ? path : path.replace(/\.ps1$/i, ".Tests.ps1");
    return !covered.has(suite);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The check name each job in a workflow reports under, counted, or null when the text is not a
// workflow this can read: not YAML, no `jobs` mapping, a job that is not a mapping, or a `name:`
// that is not a non-empty string. GitHub names a job's check after its `name:` value, or after the
// job id when the job has no `name:` key (#349). A matrix job or a reusable-workflow call reports
// under a longer name than either, so it matches no required check and reads incomplete.
function workflowJobNames(workflowText: string): Map<string, number> | null {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(workflowText);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.jobs)) return null;
  const counts = new Map<string, number>();
  for (const [id, job] of Object.entries(parsed.jobs)) {
    if (!isPlainObject(job)) return null;
    let name = id;
    if (Object.prototype.hasOwnProperty.call(job, "name")) {
      if (typeof job.name !== "string" || job.name.length === 0) return null;
      name = job.name;
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

export type JobMatch = "declared" | "undeclared" | "ambiguous" | "unreadable";

// #318, #349: a required check counts only when exactly one job of its workflow at the base commit
// reports under its name. Without that, a green run with the right name from some other workflow
// satisfies a check whose own workflow never ran, for example one a path filter skipped. The
// workflow's top-level `name:` and a step's `name:` are not jobs and never match. Two jobs reporting
// under one name read ambiguous, since a run of either would satisfy the check.
export function workflowJobMatch(workflowText: string, name: string): JobMatch {
  const counts = workflowJobNames(workflowText);
  if (counts === null) return "unreadable";
  const count = counts.get(name) ?? 0;
  if (count === 0) return "undeclared";
  return count === 1 ? "declared" : "ambiguous";
}

// Lowercase and then uppercase, because lowercasing alone keeps a long s apart from an s, and a volume that
// folds case fully, as macOS can, does not.
function foldCase(text: string): string {
  return text.toLowerCase().toUpperCase();
}

// #349: an entry ending in "/" is a directory prefix. Any other matches that exact path and everything
// under it, since the loader cannot tell a slash-less directory from a file and reading it as a file
// would silently withhold nothing for the directory's contents. Compared without case, which can only
// withhold more: on a Windows or macOS clone .CLAUDE/settings.json lands in .claude/.
function cannotVouchMatches(path: string, entry: string): boolean {
  const folded = foldCase(path);
  const rule = foldCase(entry);
  if (rule.endsWith("/")) return folded.startsWith(rule);
  return folded === rule || folded.startsWith(`${rule}/`);
}

// One of the policy's path lists, or null when it is not a list of paths, as only a hand-built policy
// can be.
function policyPaths(policy: RepoPolicy, field: (typeof POLICY_PATH_LISTS)[number]): readonly string[] | null {
  const paths: unknown = policy?.[field];
  return Array.isArray(paths) && paths.every((path) => typeof path === "string" && path.length > 0) ? paths : null;
}

// A path segment shaped like a Windows 8.3 short name. Where a volume has short names on, CLAUDE~1/x lands
// in .claude/, and git checks it out without complaint. Any such segment counts, not only ones that look
// like a floor name: once four names share a beginning, Windows hashes the next, and .claude is CL59A6~1.
const SHORT_NAME_SEGMENT = /^[^.]{1,6}~\d+(\.[^.]{1,3})?$/;

// The changed files whose change the pull request's own checks cannot vouch for, each in its own spelling.
// A .gitattributes counts at any depth: a "-diff" or "binary" marking makes every later secret scan
// print "Binary files differ" and read nothing.
export function cannotVouchPaths(changedFiles: readonly string[], policy: RepoPolicy): string[] {
  const floor = [
    // Without the slash, so a link or a submodule put in the directory's place counts as well.
    ...FIXED_FLOOR_PREFIXES.map((prefix) => prefix.slice(0, -1)),
    ...FIXED_FLOOR_FILES,
    ...POLICY_PATH_LISTS.flatMap((field) => policyPaths(policy, field) ?? []),
  ];
  return changedFiles.filter((path) => {
    const segments = path.split("/");
    if (cannotVouchMatches(segments.at(-1)!, ".gitattributes") || segments.some((segment) => SHORT_NAME_SEGMENT.test(segment))) return true;
    return floor.some((entry) => cannotVouchMatches(path, entry));
  });
}

export function computeVerification(input: {
  ci: CiEvidence;
  changedFiles: readonly string[];
  workflowText: string | null;
  extraWorkflowTexts?: Readonly<Record<string, string | null>>;
  changedFilesComplete: boolean;
  policy: RepoPolicy;
  missingLivingDocs: readonly string[];
  uncoveredDiffPaths: readonly string[];
  ciPinProblems: readonly string[];
}): Verification {
  const failed: string[] = [];
  const incomplete: string[] = [];

  // A policy with no checks, or none at all, can never read passed. hub-config.ts already refuses
  // an empty list, and this is the second line behind it, for a policy built by hand.
  const requiredChecks = Array.isArray(input.policy?.requiredChecks) ? input.policy.requiredChecks : [];
  if (requiredChecks.length === 0) incomplete.push("no required checks are configured for this repository");

  // #349: every workflow this review read, by path. Only own keys of extraWorkflowTexts count, so
  // a path missing from it reads as never read rather than as anything inherited.
  const ciPath = input.policy?.ciWorkflowPath;
  const extra = input.extraWorkflowTexts;
  const textAt = (path: string | undefined): string | null | undefined => {
    if (path === undefined) return undefined;
    if (path === ciPath) return input.workflowText;
    if (typeof extra !== "object" || extra === null || !Object.prototype.hasOwnProperty.call(extra, path)) return undefined;
    const text = extra[path];
    return typeof text === "string" || text === null ? text : undefined;
  };
  // The job names of every workflow read, by path. One that cannot be read is reported once here,
  // whether or not a check names it, since a job hidden in it could make another check ambiguous.
  const jobNamesAt = new Map<string, Map<string, number> | null>();
  const readPaths = [ciPath, ...(typeof extra === "object" && extra !== null ? Object.keys(extra) : [])];
  for (const path of readPaths) {
    if (path === undefined || jobNamesAt.has(path)) continue;
    const text = textAt(path);
    if (typeof text !== "string") continue;
    const names = workflowJobNames(text);
    jobNamesAt.set(path, names);
    if (names === null) incomplete.push(`${path} at the base commit cannot be read as a workflow with jobs`);
  }
  const absentExtra = new Set<string>();

  for (const required of requiredChecks) {
    if (required.appSlug === CODE_SCANNING_APP_SLUG) {
      // No workflow to match: verified by name and app on the head commit alone. One that names a
      // workflow came from a hand-built policy the loader would have refused.
      if (required.workflowPath !== undefined) {
        incomplete.push(`required check "${required.name}" is a code-scanning check that names a workflow, which this reviewer cannot verify`);
      }
    } else {
      const path = required.workflowPath ?? ciPath;
      const text = textAt(path);
      if (text === undefined) {
        incomplete.push(`required check "${required.name}": ${path ?? "its workflow"} was not read at the base commit`);
      } else if (text === null) {
        // The ciWorkflowPath case is reported once below, as it was before #349.
        if (path !== ciPath && path !== undefined) absentExtra.add(path);
      } else {
        // path is defined here: textAt returns a string only for a defined path.
        const own = jobNamesAt.get(path!);
        // null was reported once above, as unreadable.
        if (own === undefined) {
          incomplete.push(`required check "${required.name}": ${path} was not read at the base commit`);
        } else if (own !== null) {
          // A second job under the same name in any other workflow this review read is as
          // ambiguous as one in the same file: a run of either would satisfy the check.
          let total = 0;
          for (const names of jobNamesAt.values()) total += names?.get(required.name) ?? 0;
          if ((own.get(required.name) ?? 0) === 0) {
            incomplete.push(`required check "${required.name}" matches no job in ${path} at the base commit`);
          } else if (total > 1) {
            incomplete.push(`required check "${required.name}" matches more than one job in the workflows read at the base commit`);
          }
        }
      }
    }
  }

  // A policy with no required checks, or no policy at all, was refused above, and has nothing to bind.
  if (requiredChecks.length > 0) {
    const checks = bindRequiredChecks(input.ci, input.policy);
    failed.push(...checks.failed);
    incomplete.push(...checks.incomplete);
  }

  // bun does not type-check, so a list a source left out is a reason of its own and never reads as empty.
  const listOr = (value: unknown, missing: string): unknown[] => {
    if (Array.isArray(value)) return value;
    incomplete.push(missing);
    return [];
  };
  const pinProblems = listOr(input.ciPinProblems, "whether the CI workflows pin what they call was not checked");
  failed.push(...pinProblems.map((problem) => `the CI pin check found a problem at the ${problem}`));
  const missingDocs = listOr(input.missingLivingDocs, "whether the living documents exist at the base commit was not checked");
  if (missingDocs.length > 0) incomplete.push(`a living document is missing or empty at the base commit, so the change was not checked against it: ${missingDocs.join(", ")}`);
  const uncoveredPaths = listOr(input.uncoveredDiffPaths, "whether the diff shows every changed file was not checked");

  // Strict on purpose (I4): a non-boolean here (undefined, a stray string) must read as incomplete
  // rather than being coerced by truthiness, the same way computeEvent's reviewerOk check is strict.
  if (input.changedFilesComplete !== true) {
    incomplete.push("the changed-file listing is incomplete, so files this review never saw could decide it");
  }

  // A list that is not one (a hand-built policy) withholds rather than being skipped.
  for (const field of POLICY_PATH_LISTS) {
    if (policyPaths(input.policy, field) === null) incomplete.push(`the repository's ${field} list is malformed, so no edit can be cleared against it`);
  }

  for (const path of absentExtra) incomplete.push(`${path} is absent at the base commit`);
  if (input.workflowText === null) incomplete.push(`${input.policy?.ciWorkflowPath ?? "the CI workflow"} is absent at the base commit`);

  // The reasons below name files the pull request's author named. They go last, since render.ts cuts a
  // long list of reasons short.
  const unvouched = cannotVouchPaths(input.changedFiles, input.policy);
  if (unvouched.length > 0) incomplete.push(`the pull request edits paths its own checks cannot vouch for: ${unvouched.join(", ")}`);
  if (uncoveredPaths.length > 0) incomplete.push(`the reviewed diff does not show a change to: ${uncoveredPaths.join(", ")}`);

  if (input.workflowText !== null && input.policy?.powershellSuiteCoverage !== false) {
    // Skipped only on a literal false: running this check is the branch that
    // withholds approval, so a missing or non-boolean value must keep it, the reverse of I4's
    // strict-true reads above. SHARED_MODULE_SUITES and the sibling .Tests.ps1 convention describe
    // this repository, so any other repository's entry sets powershellSuiteCoverage to false.
    const uncovered = uncoveredPowerShellFiles(input.changedFiles, input.workflowText);
    if (uncovered.length > 0) incomplete.push(`CI runs no Pester suite for: ${uncovered.join(", ")}`);
  }

  if (failed.length > 0) return { state: "failed", reasons: [...failed, ...incomplete] };
  if (incomplete.length > 0) return { state: "incomplete", reasons: incomplete };
  return { state: "passed", reasons: [] };
}

// The one place that draws computeVerification's input out of a PrSnapshot, so its callers (pipeline.ts
// and cli.ts) cannot drift apart. The policy comes from the caller, never from the snapshot, which a
// PrSource fills in.
export function verificationOf(snapshot: PrSnapshot, policy: RepoPolicy): Verification {
  return computeVerification({
    ci: snapshot.ci,
    changedFiles: snapshot.changedFiles,
    changedFilesComplete: snapshot.changedFilesComplete,
    workflowText: snapshot.workflowText,
    extraWorkflowTexts: snapshot.extraWorkflowTexts,
    missingLivingDocs: snapshot.missingLivingDocs,
    uncoveredDiffPaths: snapshot.uncoveredDiffPaths,
    ciPinProblems: snapshot.ciPinProblems,
    policy,
  });
}

export function computeEvent(input: {
  reviewerOk: boolean;
  severities: readonly Severity[];
  verification: Verification;
}): { event: ReviewEvent; basis: string } {
  // Strict on reviewerOk (I4), and a severity outside the closed set (I2) lands on the same row as
  // invalid reviewer output (D4's first row), sharing its event and basis rather than a new basis
  // string built from a value the model supplied.
  const knownSeverities = input.severities.every((severity) => SEVERITY_SET.has(severity));
  if (input.reviewerOk !== true || !knownSeverities) {
    return { event: "COMMENT", basis: "the reviewer produced no valid findings, so this change was not reviewed" };
  }
  const loadBearing = input.severities.filter((severity) => LOAD_BEARING_SET.has(severity)).length;
  if (loadBearing > 0) {
    return { event: "REQUEST_CHANGES", basis: `${loadBearing} finding(s) at or above the severity floor` };
  }
  if (input.verification.state === "failed") {
    return { event: "REQUEST_CHANGES", basis: "the project's verification failed on the head commit" };
  }
  // D4's only APPROVE row requires the literal state "passed" (I3): anything else, including a
  // future state this file does not know about, is COMMENT rather than a fall-through APPROVE.
  if (input.verification.state !== "passed") {
    return { event: "COMMENT", basis: "the project's verification could not be confirmed on the head commit" };
  }
  return {
    event: "APPROVE",
    basis: "no finding at or above the severity floor, and the project's verification passed on the head commit",
  };
}
