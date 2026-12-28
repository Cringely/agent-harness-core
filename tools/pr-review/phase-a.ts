// Phase A of a review (#146): read the pull request, run the tool-less model on it, and write what came
// back to one file (model-run.ts) for phase B, which posts. This process reads text an attacker may have
// written, so its token is meant to be one that can only read, and nothing here can post: the source it
// is given has one method, snapshot(). See child-input.ts for where the token's permissions are fixed.
//
// The checks below run in a fixed order. The first four refuse, and nothing is written. Past them,
// when the model must not run or its answer cannot be handed over, the file is written with a
// reason in place of the answer, and phase B posts that as a review that approves nothing.

import { closeSync, lstatSync, openSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { findIdentityHits, type IdentityDecl } from "./identity";
import {
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_REASON_CHARS,
  MODEL_RUN_ARTIFACT_VERSION,
  collectStrings,
  type ArtifactResult,
  type ModelRunArtifact,
} from "./model-run";
import { checkOutsideCheckout } from "./outside-checkout";
import { buildPrompt } from "./prompt";
import { HIDDEN_FILES_NOTE } from "./tool-state";
import { RefusalError, type PrSnapshot, type PrSource, type RepoPolicy, type ReviewerRunner } from "./types";

export interface ModelPhaseDeps {
  source: PrSource;
  runner: ReviewerRunner;
  identity: IdentityDecl;
  toolRevision: string;
  toolDirty: boolean;
  policy: RepoPolicy;
  // Null when the installed claude CLI is the release the reviewer is meant to run, otherwise the problem.
  checkCli: () => string | null;
}

const failed = (reason: string): ArtifactResult => ({ ok: false, reason });

// The identity check covers object keys as well as values, since the model may have written either. Any
// hit drops the whole output: the file is handed on, and a cut version could still hold the string.
async function modelResult(deps: ModelPhaseDeps, snapshot: PrSnapshot): Promise<ArtifactResult> {
  if (snapshot.diff === null) return failed("the pull request diff was unavailable, so no model review ran");
  if (Buffer.byteLength(snapshot.diff, "utf8") > deps.policy.maxDiffBytes) return failed("the diff exceeds the review size cap, so no model review ran");
  if (snapshot.uncoveredDiffPaths.length > 0) return failed("the diff does not show every changed file whole, so no model review ran");
  const run = await deps.runner.run(buildPrompt(snapshot));
  // The diagnostic stays behind: it is claude's stderr, which can hold a path.
  if (!run.ok) return failed(run.reason.slice(0, MAX_ARTIFACT_REASON_CHARS));
  if (collectStrings(run.output).some((text) => findIdentityHits(text, deps.identity).length > 0)) {
    return failed("the model output carried an identifying string, so it was withheld");
  }
  return { ok: true, output: run.output, model: run.model, tools: run.tools };
}

export async function runModelPhase(deps: ModelPhaseDeps, options: { expectHead: string }): Promise<ModelRunArtifact> {
  // Only a literal false says clean, as in runReview().
  if (deps.toolDirty !== false) {
    throw new RefusalError(`the reviewer's checkout has uncommitted changes, so the review would not trace to committed code. ${HIDDEN_FILES_NOTE}`, "tool-dirty");
  }
  const cliProblem = deps.checkCli();
  if (cliProblem !== null) throw new RefusalError(cliProblem, "cli-version");
  const snapshot = await deps.source.snapshot();
  if (snapshot.headSha !== options.expectHead) throw new RefusalError("the pull request's head is not the expected one", "expect-head");
  // A snapshot with no number is a local one, which is no pull request in any repository.
  if (snapshot.repo !== deps.policy.repo || snapshot.number === null) {
    throw new RefusalError("the policy is not the one for the repository this pull request is in", "wrong-repo");
  }
  const { repo, number: pr, headSha, baseSha } = snapshot;
  const artifact = (result: ArtifactResult): ModelRunArtifact => ({
    version: MODEL_RUN_ARTIFACT_VERSION,
    repo,
    pr,
    headSha,
    baseSha,
    toolRevision: deps.toolRevision,
    result,
  });
  const finished = artifact(await modelResult(deps, snapshot));
  // Phase B refuses a larger file, and then nothing would be posted. Cutting the output to fit could drop
  // the finding that withholds approval.
  if (Buffer.byteLength(JSON.stringify(finished), "utf8") > MAX_ARTIFACT_BYTES) {
    return artifact(failed("the model output was too large to hand over, so it was dropped"));
  }
  return finished;
}

// The path to write to, with its directory resolved, or a RefusalError. The file can hold a private
// repository's review text, so it stays outside every checkout, like the operator's own files.
export function checkOutPath(path: string): string {
  const refuse = (rule: string) => new RefusalError(`the --out file ${rule}`, "out-path");
  if (!isAbsolute(path)) throw refuse("must be named by an absolute path");
  const parent = checkOutsideCheckout(dirname(path), "dir");
  if (!parent.ok) throw refuse(`is in a directory that ${parent.reason}`);
  const target = join(parent.real, basename(path));
  try {
    lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return target;
    throw refuse("cannot be checked");
  }
  throw refuse("already exists");
}

// Exclusive, so a file or a link put at the path since checkOutPath() is refused, not followed or
// replaced. A failed write removes the file this call created. Should that fail too, a part of the text
// is still no artifact, because it ends before the closing brace. `write` is a test seam.
export function writeArtifactFile(path: string, artifact: ModelRunArtifact, write: (fd: number, text: string) => void = writeFileSync): void {
  const text = JSON.stringify(artifact);
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch {
    throw new RefusalError("the --out file could not be created, or something is there now", "out-path");
  }
  let written = false;
  try {
    try {
      write(fd, text);
    } finally {
      closeSync(fd);
    }
    written = true;
  } catch {
    // Not the error itself, whose text holds the path.
    throw new Error("the model-run artifact could not be written");
  } finally {
    if (!written) rmSync(path, { force: true });
  }
}
