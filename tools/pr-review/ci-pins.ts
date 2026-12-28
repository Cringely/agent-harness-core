// The CI pin check (#146): every external reference the configured CI workflows run, or the local
// files they call run, must name content that cannot change afterwards, a full commit SHA or an image
// digest. A tag or a branch can be moved to other code that then passes the required check.
//
// At the head commit all of this YAML is the pull request author's text. So whatever this file cannot
// follow or read is a problem, never a clean result, and a problem string names the configured
// workflow, a fixed reason and a count, never text from the files.
//
// Not covered: a job's `container` and `services` images, a Dockerfile's base image, what a `run`
// line downloads, and what a pinned external action or workflow itself refers to.

import { extraWorkflowPaths, repoPathProblem, workflowPathProblem } from "./repo-policy";
import type { RepoPolicy } from "./types";

const MAX_FILES = 20;
// Over all the files of one scan. A file built from YAML merge keys costs Bun 1.3.14 about seven
// times as long for twice the size: 32 KB took 5 seconds, 64 KB took 35 seconds and over 4 GB of
// memory, and 128 KB took more than a minute.
const MAX_SCAN_CHARS = 64_000;

const SEGMENT = "[A-Za-z0-9_.-]+";
const PINNED_ACTION_RE = new RegExp(`^${SEGMENT}(?:/${SEGMENT})+@[0-9a-f]{40}$`);
const PINNED_IMAGE_RE = /^docker:\/\/[A-Za-z0-9][A-Za-z0-9_.:/-]*@sha256:[0-9a-f]{64}$/;
const LOCAL_PATH_RE = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`);

type Reference = { kind: "pinned" } | { kind: "local"; target: string } | { kind: "problem"; reason: string };

const isPlainPath = (path: string) => LOCAL_PATH_RE.test(path) && repoPathProblem(path, { dirPrefix: false }) === null;

// Every reference is exactly one of the three, so none can be both unpinned and unreported.
function classify(uses: string): Reference {
  if (/^docker:\/\//i.test(uses)) {
    return PINNED_IMAGE_RE.test(uses) ? { kind: "pinned" } : { kind: "problem", reason: "a container image is not pinned to a digest" };
  }
  if (uses === "./") return { kind: "local", target: "action.yml" };
  if (uses.startsWith("./")) {
    const path = uses.slice(2).replace(/\/$/, "");
    if (!isPlainPath(path)) return { kind: "problem", reason: "a local reference has a path this check cannot follow" };
    return { kind: "local", target: workflowPathProblem(path) === null ? path : `${path}/action.yml` };
  }
  if (PINNED_ACTION_RE.test(uses) && isPlainPath(uses.slice(0, uses.indexOf("@")))) return { kind: "pinned" };
  return { kind: "problem", reason: "an external reference is not pinned to a full commit SHA" };
}

// Null for a pinned external reference and for a local one localTargets can name a file for.
export function pinProblem(uses: string): string | null {
  const reference = classify(uses);
  return reference.kind === "problem" ? reference.reason : null;
}

// The repository files the local references among `uses` name: a reusable workflow as itself, any
// other directory as its action.yml.
export function localTargets(uses: readonly string[]): string[] {
  return uses.map(classify).flatMap((reference) => (reference.kind === "local" ? [reference.target] : []));
}

function mapping(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a YAML mapping");
  return value as Record<string, unknown>;
}

// Every reference in a workflow or in an action's metadata file. Throws on anything that is not
// shaped like either, since a reference in a shape this does not know would otherwise go unseen. That
// includes a file of several YAML documents, which parses to a list.
export function parseUses(yamlText: string): string[] {
  const found: string[] = [];
  const add = (uses: unknown) => {
    if (typeof uses !== "string") throw new Error("expected a reference to be a string");
    found.push(uses);
  };
  const addSteps = (steps: unknown) => {
    if (steps === undefined) return;
    if (!Array.isArray(steps)) throw new Error("expected steps to be a list");
    for (const step of steps.map(mapping)) if (step.uses !== undefined) add(step.uses);
  };

  const file = mapping(Bun.YAML.parse(yamlText));
  if (file.jobs === undefined && file.runs === undefined) throw new Error("expected jobs or runs");
  if (file.jobs !== undefined) {
    for (const job of Object.values(mapping(file.jobs)).map(mapping)) {
      if (job.uses !== undefined) add(job.uses);
      addSteps(job.steps);
    }
  }
  if (file.runs !== undefined) {
    const runs = mapping(file.runs);
    addSteps(runs.steps);
    // The other form of image is a path to a local Dockerfile.
    if (String(runs.using).toLowerCase() === "docker" && (typeof runs.image !== "string" || /^docker:\/\//i.test(runs.image))) add(runs.image);
  }
  return found;
}

// Scans the workflow and, breadth first, every local file it reaches. `read` answers null for a path
// that does not exist. Each problem is one kind of thing found, with a count.
export async function collectPinProblems(
  read: (path: string) => Promise<string | null>,
  workflowPath: string,
  maxFiles: number = MAX_FILES,
): Promise<string[]> {
  const counts = new Map<string, number>();
  const note = (reason: string) => counts.set(reason, (counts.get(reason) ?? 0) + 1);

  const paths = new Set([workflowPath]);
  let scanned = 0;
  let chars = 0;
  // A Set's iteration also visits what is added during it, and visits nothing twice.
  for (const path of paths) {
    if (scanned === maxFiles) {
      note(`there are more than ${maxFiles} files to scan`);
      break;
    }
    scanned++;
    let text = await read(path);
    // GitHub reads action.yaml when there is no action.yml.
    if (text === null && workflowPathProblem(path) !== null) text = await read(path.replace(/\.yml$/, ".yaml"));
    if (text === null) {
      note("a workflow or local action file is missing");
      continue;
    }
    chars += text.length;
    if (chars > MAX_SCAN_CHARS) {
      note("there is more text to scan than this check reads");
      break;
    }
    let uses: string[];
    try {
      uses = parseUses(text);
    } catch {
      note("a file cannot be read as a workflow or an action");
      continue;
    }
    for (const reason of uses.map(pinProblem)) if (reason !== null) note(reason);
    for (const target of localTargets(uses)) paths.add(target);
  }
  return [...counts].map(([reason, count]) => `${workflowPath}: ${reason}${count > 1 ? ` (${count} times)` : ""}`);
}

// PrSnapshot.ciPinProblems: every workflow that carries a required check (#349), at both commits. The
// pull request's checks run a merge of the two, so a reference in either can be one they ran.
export async function collectSidePinProblems(
  policy: RepoPolicy,
  sides: Record<"base" | "head", (path: string) => Promise<string | null>>,
): Promise<string[]> {
  const problems: string[] = [];
  for (const side of ["base", "head"] as const) {
    for (const path of [policy.ciWorkflowPath, ...extraWorkflowPaths(policy)]) {
      for (const problem of await collectPinProblems(sides[side], path)) problems.push(`${side}: ${problem}`);
    }
  }
  return problems;
}
