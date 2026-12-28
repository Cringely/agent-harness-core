// The field rules for one repository's review policy (#318, #349): which check names, app slugs and
// repository paths are acceptable. hub-config.ts applies them to the operator's file, and the two
// pull request sources apply the path rules again to the policy they are handed. Each rule is a
// plain function returning null, or a reason that never quotes the value.

import { CODE_SCANNING_APP_SLUG, type RepoPolicy, type RequiredCheck } from "./types";

const MAX_WORKFLOW_PATH_CHARS = 200;
const MAX_CHECK_NAME_CHARS = 100;
const MAX_REPO_PATH_CHARS = 200;
// GitHub Actions, plus the code-scanning app (#349). verdict.ts discounts a pull request that edits
// .github/workflows/ or .github/actions/, and no rule discounts an edit to another CI system's
// config, so a check from another app could be satisfied by the pull request it vouches for. Code
// scanning's default setup is configured in the repository's settings, which no pull request edits.
export const ACTIONS_APP_SLUG = "github-actions";
const ALLOWED_APP_SLUGS: readonly string[] = [ACTIONS_APP_SLUG, CODE_SCANNING_APP_SLUG];
const APP_SLUG_RE = /^[a-z0-9-]+$/;

// C0, DEL, C1, and the invisible and directional marks types.ts's UNSAFE_CHARS lists. Built from
// code points, not escape sequences, so no tool round trip can turn one into a raw byte.
const UNSAFE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x61c, 0x61c],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
];

export function hasUnsafeChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (UNSAFE_RANGES.some(([low, high]) => code >= low && code <= high)) return true;
  }
  return false;
}

// The one workflow-path rule, used by hub-config.ts and policyPathsProblem below. A dot-dot segment
// survives encodeURIComponent and URL normalisation would resolve it to another API endpoint fetched
// with the installation token. A directory path returns a JSON listing the raw fetch would read as
// file text. Returns null when the value is acceptable, otherwise the reason.
export function workflowPathProblem(value: unknown): string | null {
  if (typeof value !== "string") return "must be a string";
  if (value.length === 0) return "must not be empty";
  if (value.length > MAX_WORKFLOW_PATH_CHARS) return `must be at most ${MAX_WORKFLOW_PATH_CHARS} characters`;
  if (hasUnsafeChar(value)) return "must not contain control or invisible characters";
  if (value.includes("\\")) return "must use forward slashes only";
  if (value.startsWith("/")) return "must be relative to the repository root";
  if (value.endsWith("/")) return "must name a file, not a directory";
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "must not contain an empty, . or .. segment";
  }
  // GitHub reads workflows only directly under .github/workflows/.
  if (segments.length !== 3 || segments[0] !== ".github" || segments[1] !== "workflows") {
    return "must be a file directly under .github/workflows/";
  }
  if (!/\.ya?ml$/.test(value)) return "must end in .yml or .yaml";
  return null;
}

export function checkNameProblem(value: unknown): string | null {
  if (typeof value !== "string") return "must be a string";
  if (value.length === 0) return "must not be empty";
  if (value.length > MAX_CHECK_NAME_CHARS) return `must be at most ${MAX_CHECK_NAME_CHARS} characters`;
  if (hasUnsafeChar(value)) return "must not contain control or invisible characters";
  if (value.trim() !== value) return "must not have leading or trailing whitespace";
  return null;
}

export function appSlugProblem(value: unknown): string | null {
  if (typeof value !== "string") return "must be a string";
  if (!APP_SLUG_RE.test(value)) return "must be lowercase letters, digits and hyphens";
  if (!ALLOWED_APP_SLUGS.includes(value)) return `must be one of ${ALLOWED_APP_SLUGS.map((slug) => `"${slug}"`).join(", ")} in this reviewer version`;
  return null;
}

// One repository-relative path. With dirPrefix (cannotVouchAdd, #349) a trailing "/" makes it a
// directory prefix, and otherwise it names one path and everything under it. Without dirPrefix
// (livingDocs, projectStandards) it names a file. Same character rules as a workflow path, with no
// directory restriction.
export function repoPathProblem(value: unknown, options: { dirPrefix: boolean }): string | null {
  if (typeof value !== "string") return "must be a string";
  if (value.length === 0) return "must not be empty";
  if (value.length > MAX_REPO_PATH_CHARS) return `must be at most ${MAX_REPO_PATH_CHARS} characters`;
  if (hasUnsafeChar(value)) return "must not contain control or invisible characters";
  if (value.includes("\\")) return "must use forward slashes only";
  if (value.startsWith("/")) return "must be relative to the repository root";
  if (value.endsWith("/") && !options.dirPrefix) return "must name a file, not a directory";
  const body = value.endsWith("/") ? value.slice(0, -1) : value;
  if (body.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "must not contain an empty, . or .. segment";
  }
  return null;
}

// Every policy path a pull request source reads at the base commit, checked again in each source's
// constructor. The loader has checked them already. They are checked twice because GitHubClient puts
// them into a contents-API URL fetched with the installation token.
export function policyPathsProblem(policy: RepoPolicy): string | null {
  const checkPaths = policy.requiredChecks.map((check) => check.workflowPath).filter((path) => path !== undefined);
  for (const path of [policy.ciWorkflowPath, ...checkPaths]) {
    const problem = workflowPathProblem(path);
    if (problem !== null) return `a workflow path ${problem}`;
  }
  for (const field of ["livingDocs", "projectStandards"] as const) {
    for (const path of policy[field]) {
      const problem = repoPathProblem(path, { dirPrefix: false });
      if (problem !== null) return `a ${field} path ${problem}`;
    }
  }
  return null;
}

// The workflow whose job a required check is.
export function checkWorkflowPath(policy: RepoPolicy, check: RequiredCheck): string {
  return check.workflowPath ?? policy.ciWorkflowPath;
}

// #349: the per-check workflows other than ciWorkflowPath, each once, in policy order. A source reads
// each at the base commit into PrSnapshot.extraWorkflowTexts.
export function extraWorkflowPaths(policy: RepoPolicy): string[] {
  const paths: string[] = [];
  for (const check of policy.requiredChecks) {
    const path = check.workflowPath;
    if (path !== undefined && path !== policy.ciWorkflowPath && !paths.includes(path)) paths.push(path);
  }
  return paths;
}
