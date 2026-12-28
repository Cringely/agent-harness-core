// The CI pin check (#146): every external reference the configured CI workflows run, or the local
// files they call run, must name content that cannot change afterwards, a full commit SHA or an image
// digest. A tag or a branch can be moved to other code that then passes the required check.
//
// At the head commit all of this YAML is the pull request author's text. So whatever this file cannot
// follow or read is a problem, never a clean result, and a problem string names the configured
// workflow, a fixed reason and a count, never text from the files.
//
// Not covered: a Dockerfile's base image, what a `run` line downloads, what a container's `options`
// add to the docker command, what a pinned external action or workflow itself refers to, and a local
// path that a second checkout step put in the workspace, where the repository's own file is read
// instead.
//
// Nor is a file git merges from edits on both sides. Under .github/ the pull request's edit withholds
// approval (verdict.ts). Elsewhere the file belongs to a local action, and an author who edits one can
// already put any command in it.
//
// A duplicated key is not looked for either. Bun keeps the last one and does not say so.
// - In a workflow file it cannot come from the pull request under review and be approved. Every workflow
//   scanned here, a check's own and a local reusable one included, is a file directly under
//   .github/workflows/ (workflowPathProblem), so the edit withholds approval.
// - In an action file elsewhere the runner's own reader refuses it, read in its source (actions/runner
//   main, 2026-12-28) and not run.
// Two cases are left, and nobody here has read or tested what GitHub does with either. One is a workflow
// file that already has one at the base commit, put there by a hand merge or before the repository was
// enrolled. The reference Bun drops then goes unreported on every review. The other is a workflow file
// that is a link to a file outside .github/, where an edit to that file does not withhold approval.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowlistedEnv } from "./child-env";
import { extraWorkflowPaths, repoPathProblem, workflowPathProblem } from "./repo-policy";
import type { RepoPolicy } from "./types";

// Per scan. Without a cap, a head commit whose local actions call each other decides how many GitHub
// requests one review makes. A local action folder is one file here and two requests, one for each name
// its metadata can have. A real workflow calls a handful, and more than this is a problem, not a pass.
const MAX_FILES = 20;
// Over all the files of one scan. It limits the memory a parse can take and what the child prints. It
// does not limit the time: a merge key that lists one wide mapping over and over took Bun 1.3.14
// 5 seconds at 16 KB and up to 37 at 32 KB, and a cap low enough to stop that would refuse ordinary
// workflows.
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

// `reads` is every key the caller looks up in this mapping, all lowercase. One written in another case
// throws, because whether GitHub would read it as the key was not checked.
function mapping(value: unknown, reads: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a YAML mapping");
  if (Object.keys(value).some((key) => !reads.includes(key) && reads.includes(key.toLowerCase()))) throw new Error("expected a key in lowercase");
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
  // A container is named without the docker:// a step needs. Putting it in front makes an image the
  // only thing the value can be read as. An empty string is reported too, because whether GitHub takes
  // one to mean no container was not checked.
  const addImage = (image: unknown) => {
    if (typeof image !== "string") throw new Error("expected an image to be a string");
    found.push(`docker://${image}`);
  };
  const addSteps = (steps: unknown) => {
    if (steps === undefined) return;
    if (!Array.isArray(steps)) throw new Error("expected steps to be a list");
    for (const step of steps.map((value) => mapping(value, ["uses"]))) if (step.uses !== undefined) add(step.uses);
  };

  const file = mapping(Bun.YAML.parse(yamlText), ["jobs", "runs"]);
  if (file.jobs === undefined && file.runs === undefined) throw new Error("expected jobs or runs");
  if (file.jobs !== undefined) {
    for (const job of Object.values(mapping(file.jobs)).map((value) => mapping(value, ["uses", "steps", "container", "services"]))) {
      if (job.uses !== undefined) add(job.uses);
      addSteps(job.steps);
      if (job.container !== undefined) addImage(typeof job.container === "string" ? job.container : mapping(job.container, ["image"]).image);
      if (job.services !== undefined) for (const service of Object.values(mapping(job.services))) addImage(mapping(service, ["image"]).image);
    }
  }
  if (file.runs !== undefined) {
    const runs = mapping(file.runs, ["using", "steps", "image"]);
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

// Answers null for a path that does not exist.
type Read = (path: string) => Promise<string | null>;

// One workflow at one commit, with what follow() has found so far.
interface Scan {
  readonly read: Read;
  readonly workflowPath: string;
  readonly maxFiles: number;
  readonly budget: ParseBudget;
  // The paths looked for, and those among them that do not exist.
  readonly reached: Set<string>;
  readonly absent: Set<string>;
  // The workflow, and what this commit's own files call. Only one of these has to exist.
  readonly named: Set<string>;
  readonly counts: Map<string, number>;
  chars: number;
  // A limit was hit. That is a problem already, and nothing more is read.
  stopped: boolean;
}

const newScan = (read: Read, workflowPath: string, maxFiles: number, budget: ParseBudget): Scan => ({
  read,
  workflowPath,
  maxFiles,
  budget,
  reached: new Set(),
  absent: new Set(),
  named: new Set([workflowPath]),
  counts: new Map(),
  chars: 0,
  stopped: false,
});

// Each problem is one kind of thing found, with a count.
const scanProblems = ({ counts, workflowPath }: Scan) =>
  [...counts].map(([reason, count]) => `${workflowPath}: ${reason}${count > 1 ? ` (${count} times)` : ""}`);

// Scans the files at `from` that the scan has not reached yet and, breadth first, every local file
// they reach.
async function follow(scan: Scan, from: Iterable<string>): Promise<void> {
  const note = (reason: string, times = 1) => scan.counts.set(reason, (scan.counts.get(reason) ?? 0) + times);
  const stop = (reason: string) => {
    note(reason);
    scan.stopped = true;
  };
  const noteMissing = () => note("a workflow or local action file is missing");

  // A Set's iteration also visits what is added during it.
  const paths = new Set(from);
  for (const path of paths) {
    if (scan.stopped) return;
    if (scan.reached.has(path)) continue;
    if (scan.reached.size === scan.maxFiles) return stop(`there are more than ${scan.maxFiles} files to scan`);
    scan.reached.add(path);
    let text = await scan.read(path);
    // GitHub reads action.yaml when there is no action.yml. Beside one it is still a problem, since it
    // runs in the merge once the other side deletes the action.yml.
    if (workflowPathProblem(path) !== null) {
      const other = await scan.read(path.replace(/\.yml$/, ".yaml"));
      if (text !== null && other !== null) note("a local action folder holds both action.yml and action.yaml");
      text ??= other;
    }
    if (text === null) {
      scan.absent.add(path);
      if (scan.named.has(path)) noteMissing();
      continue;
    }
    scan.chars += text.length;
    if (scan.chars > MAX_SCAN_CHARS) return stop("there is more text to scan than this check reads");
    const parsed = await parseInChild(text, scan.budget);
    if (parsed.kind === "out of time") return stop("the files take too long to parse");
    if (parsed.kind === "unreadable") {
      note("a file cannot be read as a workflow or an action");
      continue;
    }
    for (const [uses, count] of parsed.uses) {
      const reason = pinProblem(uses);
      if (reason !== null) note(reason, count);
      for (const target of localTargets([uses])) {
        if (!scan.named.has(target) && scan.absent.has(target)) noteMissing();
        scan.named.add(target);
        paths.add(target);
      }
    }
  }
}

// Scans the workflow and every local file it reaches.
export async function collectPinProblems(
  read: Read,
  workflowPath: string,
  maxFiles: number = MAX_FILES,
  budget: ParseBudget = { remainingMs: PARSE_BUDGET_MS },
): Promise<string[]> {
  const scan = newScan(read, workflowPath, maxFiles, budget);
  await follow(scan, [workflowPath]);
  return scanProblems(scan);
}

// PrSnapshot.ciPinProblems: every workflow that carries a required check (#349), at both commits. The
// base goes first, so an author's file cannot use up the time the base needs.
//
// The pull request's checks run a merge of the two commits, and a clean scan of each does not cover
// it: the base's workflow can call an action the head's does not, and run the head's copy of it. So a
// file either side reaches is then read on the other side too, until neither reaches a new one. A copy
// that is not there is no problem, since the merge may not have it either. Still not covered is a file
// that only the merge has, joined by git from edits on both sides (see the header).
export async function collectSidePinProblems(
  policy: RepoPolicy,
  sides: Record<"base" | "head", Read>,
  budget: ParseBudget = { remainingMs: PARSE_BUDGET_MS },
): Promise<string[]> {
  const start = (side: "base" | "head") =>
    [policy.ciWorkflowPath, ...extraWorkflowPaths(policy)].map((path) => newScan(sides[side], path, MAX_FILES, budget));
  const base = start("base");
  const head = start("head");
  for (const scan of [...base, ...head]) await follow(scan, [scan.workflowPath]);
  for (const [i, baseScan] of base.entries()) {
    const headScan = head[i]!;
    let before: number;
    do {
      before = baseScan.reached.size + headScan.reached.size;
      await follow(baseScan, headScan.reached);
      await follow(headScan, baseScan.reached);
    } while (baseScan.reached.size + headScan.reached.size > before);
  }
  return [...base.flatMap(scanProblems).map((problem) => `base: ${problem}`), ...head.flatMap(scanProblems).map((problem) => `head: ${problem}`)];
}

// The child parseInChild starts: the file's text on stdin, each distinct reference with its count on
// stdout. Counted here because aliases can turn 64 KB into millions of references. A file parseUses
// refuses ends the process with an error code.
if (import.meta.main) {
  const counts = new Map<string, number>();
  for (const uses of parseUses(await Bun.stdin.text())) counts.set(uses, (counts.get(uses) ?? 0) + 1);
  await Bun.write(Bun.stdout, JSON.stringify([...counts]));
}
