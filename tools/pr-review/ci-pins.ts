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

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowlistedEnv } from "./child-env";
import { extraWorkflowPaths, repoPathProblem, workflowPathProblem } from "./repo-policy";
import type { RepoPolicy } from "./types";

const MAX_FILES = 20;
// Over all the files of one scan. It limits the memory a parse can take and what the child prints. It
// does not limit the time: a merge key that lists one wide mapping over and over took Bun 1.3.14
// 5 seconds at 16 KB and up to 37 at 32 KB, and this repository's own test.yml is 19 KB.
const MAX_SCAN_CHARS = 64_000;
// For all the parsing of one snapshot, process starts included. An ordinary file takes about a tenth
// of a second.
const PARSE_BUDGET_MS = 20_000;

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

// The characters the runner and Bun read differently, so that one can hide a step from the other. Next
// line, line separator and paragraph separator end a line, and so a comment, in the runner's YAML
// parser (YamlDotNet) and not in Bun's. A NUL is in every UTF-16 file: .NET honors its byte-order
// mark, and this tool decodes all text as UTF-8, where the same bytes can be a comment.
const READ_DIFFERENTLY = [0x0000, 0x0085, 0x2028, 0x2029].map((code) => String.fromCharCode(code));

// Every reference in a workflow or in an action's metadata file. Throws on anything that is not
// shaped like either, since a reference in a shape this does not know would otherwise go unseen. That
// includes a file of several YAML documents, which parses to a list.
export function parseUses(yamlText: string): string[] {
  if (READ_DIFFERENTLY.some((char) => yamlText.includes(char))) throw new Error("expected no character the runner reads differently");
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

// The parsing time left. Every scan of one snapshot spends from the same one.
export interface ParseBudget {
  remainingMs: number;
}

type Parsed = { kind: "read"; uses: [uses: string, count: number][] } | { kind: "unreadable" } | { kind: "out of time" };

// parseUses in a child process, because Bun's parser runs to its end once called and only ending its
// process stops it. The child is this file, see the end. It gets no token (allowlistedEnv) and an
// empty directory, since bun reads a bunfig.toml and .env from the one it starts in.
async function parseInChild(text: string, budget: ParseBudget): Promise<Parsed> {
  if (budget.remainingMs <= 0) return { kind: "out of time" };
  const started = performance.now();
  const cwd = mkdtempSync(join(tmpdir(), "pr-review-pins-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      cwd,
      env: allowlistedEnv(process.env),
      stdin: new Blob([text]),
      stdout: "pipe",
      stderr: "ignore",
    });
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, budget.remainingMs);
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    clearTimeout(timer);
    if (killed) return { kind: "out of time" };
    return exitCode === 0 ? { kind: "read", uses: JSON.parse(output) } : { kind: "unreadable" };
  } finally {
    budget.remainingMs -= performance.now() - started;
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Scans the workflow and, breadth first, every local file it reaches. `read` answers null for a path
// that does not exist. Each problem is one kind of thing found, with a count.
export async function collectPinProblems(
  read: (path: string) => Promise<string | null>,
  workflowPath: string,
  maxFiles: number = MAX_FILES,
  budget: ParseBudget = { remainingMs: PARSE_BUDGET_MS },
): Promise<string[]> {
  const counts = new Map<string, number>();
  const note = (reason: string, times = 1) => counts.set(reason, (counts.get(reason) ?? 0) + times);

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
    const parsed = await parseInChild(text, budget);
    if (parsed.kind === "out of time") {
      note("the files take too long to parse");
      break;
    }
    if (parsed.kind === "unreadable") {
      note("a file cannot be read as a workflow or an action");
      continue;
    }
    for (const [uses, count] of parsed.uses) {
      const reason = pinProblem(uses);
      if (reason !== null) note(reason, count);
      for (const target of localTargets([uses])) paths.add(target);
    }
  }
  return [...counts].map(([reason, count]) => `${workflowPath}: ${reason}${count > 1 ? ` (${count} times)` : ""}`);
}

// PrSnapshot.ciPinProblems: every workflow that carries a required check (#349), at both commits. The
// pull request's checks run a merge of the two, so a reference in either can be one they ran. The base
// goes first, so an author's file cannot use up the time the base needs.
export async function collectSidePinProblems(
  policy: RepoPolicy,
  sides: Record<"base" | "head", (path: string) => Promise<string | null>>,
  budget: ParseBudget = { remainingMs: PARSE_BUDGET_MS },
): Promise<string[]> {
  const problems: string[] = [];
  for (const side of ["base", "head"] as const) {
    for (const path of [policy.ciWorkflowPath, ...extraWorkflowPaths(policy)]) {
      for (const problem of await collectPinProblems(sides[side], path, MAX_FILES, budget)) problems.push(`${side}: ${problem}`);
    }
  }
  return problems;
}

// The child parseInChild starts: the file's text on stdin, each distinct reference with its count on
// stdout. Counted here because aliases can turn 64 KB into millions of references. A file parseUses
// refuses ends the process with an error code.
if (import.meta.main) {
  const counts = new Map<string, number>();
  for (const uses of parseUses(await Bun.stdin.text())) counts.set(uses, (counts.get(uses) ?? 0) + 1);
  await Bun.write(Bun.stdout, JSON.stringify([...counts]));
}
