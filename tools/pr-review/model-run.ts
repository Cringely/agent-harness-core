// The model-run artifact (#146): the one file the phase that runs the model hands to the phase that
// posts. The first reads untrusted pull request text and holds nothing that can write. The second
// treats the file as untrusted input: its shape is checked here, its repository, pull request, head
// and tool revision are compared with what the poster was asked to review, and its head and base with
// the poster's own snapshot. Then the recorded result goes through runReview() like a live run's.
//
// A result holds a finished run's output or a failed run's reason. The phase that writes the file puts a
// reason of its own or the runner's there, but the phase that reads it cannot tell, so to it the reason
// is untrusted text of at most 500 characters. The runner's diagnostic is for the operator's console
// and can carry a path, so it has no place in the file, and a result that has one is refused.
//
// Every refusal is fixed text that quotes nothing from the file and never names its path.
//
// phase-a.ts writes one and phase-b.ts reads it.

import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { hasExactKeys, isPlainObject } from "./findings";
import { hasRepeatedKey } from "./hub-config";
import { EXPECTED_TOOLS, REVIEWER_MODEL } from "./runner";
import { RefusalError, SHA_RE, parseRepo, type PrSnapshot, type PrSource, type ReviewerRunner, type RunnerResult } from "./types";

export const MODEL_RUN_ARTIFACT_VERSION = 1;
export const MAX_ARTIFACT_REASON_CHARS = 500;
export const MAX_ARTIFACT_BYTES = 2_000_000;

export type ArtifactResult = { ok: true; output: unknown; model: string; tools: string[] } | { ok: false; reason: string };

export interface ModelRunArtifact {
  version: typeof MODEL_RUN_ARTIFACT_VERSION;
  repo: string;
  pr: number;
  headSha: string;
  baseSha: string;
  toolRevision: string;
  result: ArtifactResult;
}

function isSha(value: unknown): value is string {
  return typeof value === "string" && SHA_RE.test(value);
}

// Null when the value is not a result. A finished run's output is passed on unchecked on purpose:
// runReview() validates it exactly as it validates a live run's, so there is one place that decides
// what a review is, and output it cannot read ends as a failed review, never as an approval.
function resultOf(raw: unknown): ArtifactResult | null {
  if (!isPlainObject(raw)) return null;
  if (raw.ok === true) {
    if (!hasExactKeys(raw, ["ok", "output", "model", "tools"]) || raw.model !== REVIEWER_MODEL) return null;
    const { tools } = raw;
    if (!Array.isArray(tools) || tools.length !== EXPECTED_TOOLS.length || !EXPECTED_TOOLS.every((tool, i) => tools[i] === tool)) return null;
    return { ok: true, output: raw.output, model: REVIEWER_MODEL, tools: [...EXPECTED_TOOLS] };
  }
  if (raw.ok !== false || !hasExactKeys(raw, ["ok", "reason"])) return null;
  const { reason } = raw;
  if (typeof reason !== "string" || reason === "" || reason.length > MAX_ARTIFACT_REASON_CHARS) return null;
  return { ok: false, reason };
}

export function validateModelRunArtifact(raw: unknown): { ok: true; value: ModelRunArtifact } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: "it is not a JSON object" };
  if (!hasExactKeys(raw, ["version", "repo", "pr", "headSha", "baseSha", "toolRevision", "result"])) {
    return { ok: false, reason: "its top-level keys differ from the contract" };
  }
  const { version, repo, pr, headSha, baseSha, toolRevision } = raw;
  if (version !== MODEL_RUN_ARTIFACT_VERSION) return { ok: false, reason: "its version is not supported" };
  if (typeof repo !== "string" || parseRepo(repo) === null) return { ok: false, reason: "its repository is not owner/name" };
  if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr < 1) return { ok: false, reason: "its pull request is not a positive whole number" };
  if (!isSha(headSha) || !isSha(baseSha) || !isSha(toolRevision)) {
    return { ok: false, reason: "its head, base and tool revision are not all full commit SHAs" };
  }
  const result = resultOf(raw.result);
  if (result === null) return { ok: false, reason: "its result differs from the contract" };
  return { ok: true, value: { version, repo, pr, headSha, baseSha, toolRevision, result } };
}

// Null when the artifact is for the review that was asked for, otherwise what differs. Compared
// exactly, case included, like every other repository lookup here. The base commit is not in this
// comparison because the caller does not know it yet: pinnedSource() holds the snapshot to it.
export function checkArtifactBinding(
  artifact: ModelRunArtifact,
  expected: { repo: string; pr: number; headSha: string; toolRevision: string },
): string | null {
  if (artifact.repo !== expected.repo) return "the model-run artifact is for another repository";
  if (artifact.pr !== expected.pr) return "the model-run artifact is for another pull request";
  if (artifact.headSha !== expected.headSha) return "the model-run artifact is for another head commit";
  if (artifact.toolRevision !== expected.toolRevision) return "the model-run artifact was written by another revision of the reviewer";
  return null;
}

// Every string in a JSON value, for a caller that scans them. Object keys count too: the model may
// have written those as well, and a value scan alone would miss what they hold. A list of what is left
// to visit stands in for recursion, which deep nesting would overflow.
export function collectStrings(value: unknown): string[] {
  const strings: string[] = [];
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === "string") strings.push(next);
    if (typeof next !== "object" || next === null) continue;
    const parts: unknown[] = Array.isArray(next) ? next : Object.entries(next).flat();
    // Last part first, so the strings come out in the order they are written.
    for (let i = parts.length - 1; i >= 0; i--) pending.push(parts[i]);
  }
  return strings;
}

export class ArtifactRunner implements ReviewerRunner {
  constructor(private readonly result: ArtifactResult) {}

  // The prompt is ignored: the model already answered, in the other phase.
  async run(): Promise<RunnerResult> {
    return this.result;
  }
}

// The source with every snapshot held to the commits the model reviewed. Required, so a method added
// to PrSource has to be wrapped here too, an optional one included. A test holds the two together.
export function pinnedSource(inner: PrSource, pin: { headSha: string; baseSha: string }): PrSource {
  const pinned: Required<PrSource> = {
    async snapshot(): Promise<PrSnapshot> {
      const snapshot = await inner.snapshot();
      if (snapshot.headSha !== pin.headSha) throw new RefusalError("the pull request's head is not the one the model reviewed; nothing was posted", "head-moved");
      if (snapshot.baseSha !== pin.baseSha) throw new RefusalError("the pull request's base is not the one the model reviewed; nothing was posted", "base-changed");
      return snapshot;
    },
  };
  return pinned;
}

type Lstat = (path: string) => { isFile(): boolean };

function unusable(rule: string): RefusalError {
  return new RefusalError(`the model-run artifact ${rule}`, "artifact-invalid");
}

// The path is checked first, so a link is refused and a pipe is never opened. That check alone could
// be raced, so the kind and the size are checked again on the open handle, and the bytes come from
// that same handle. Whatever is put at the path afterwards is not read.
function readRegularFile(path: string, lstat: Lstat): Uint8Array {
  try {
    if (!lstat(path).isFile()) throw unusable("is not a regular file");
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw unusable("is not a regular file");
      if (stat.size > MAX_ARTIFACT_BYTES) throw unusable(`is larger than ${MAX_ARTIFACT_BYTES} bytes`);
      const bytes = readFileSync(fd);
      // It may have grown since.
      if (bytes.length > MAX_ARTIFACT_BYTES) throw unusable(`is larger than ${MAX_ARTIFACT_BYTES} bytes`);
      return bytes;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof RefusalError) throw error;
    throw unusable("cannot be read");
  }
}

// lstat is a test seam, for a file swapped just after the path check. No caller passes it outside a test.
export function readArtifactFile(path: string, lstat: Lstat = lstatSync): ModelRunArtifact {
  const bytes = readRegularFile(path, lstat);
  let text: string;
  try {
    // Fatal, because a lenient read swaps bad bytes for a replacement character. ignoreBOM keeps a
    // byte order mark in the text, and JSON.parse refuses it.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw unusable("is not UTF-8 text");
  }
  let parsed: unknown;
  let repeatsKey: boolean;
  try {
    parsed = JSON.parse(text);
    // In here because it walks the parsed value, and nesting deep enough overflows the stack.
    repeatsKey = hasRepeatedKey(text, parsed);
  } catch {
    throw unusable("is not valid JSON, or nests too deeply to check");
  }
  // JSON.parse keeps the last of two, so the first would go unseen.
  if (repeatsKey) throw unusable("repeats a key");
  const checked = validateModelRunArtifact(parsed);
  if (!checked.ok) throw unusable(`is invalid: ${checked.reason}`);
  return checked.value;
}
