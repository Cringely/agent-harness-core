// Phase B of a review (#146): take the file phase A wrote, take a snapshot of its own, compute the event in
// code and post the review. This process holds a token that can post, so it starts no model. What the model
// answered is read from the file and nowhere else, and the file is untrusted input, because the process that
// wrote it had read text an attacker may have written.
//
// The file decides none of what a review turns on besides the findings. The repository, pull request, head
// and tool revision come from the caller and must equal the file's. The base, the diff, CI and the
// repository's visibility come from the snapshot taken here, and the policy from the operator.

import type { IdentityDecl } from "./identity";
import { ArtifactRunner, checkArtifactBinding, pinnedSource, type ModelRunArtifact } from "./model-run";
import { runReview, type ReviewOutcome } from "./pipeline";
import type { PublicScan } from "./public-scan";
import { RefusalError, SEVERITY_SET, type PrSource, type RepoPolicy, type ReviewEvent, type ReviewPoster, type Severity } from "./types";

export interface PostPhaseDeps {
  source: PrSource;
  poster: ReviewPoster;
  identity: IdentityDecl;
  // Whether the identity scan has the claude CLI's own account email (pipeline.ts).
  accountEmail: boolean;
  toolRevision: string;
  toolDirty: boolean;
  policy: RepoPolicy;
  publicScan: PublicScan | null;
  botUserId: number;
}

export async function runPostPhase(deps: PostPhaseDeps, options: { expectHead: string; pr: number; artifact: ModelRunArtifact }): Promise<ReviewOutcome> {
  const { artifact } = options;
  const mismatch = checkArtifactBinding(artifact, { repo: deps.policy.repo, pr: options.pr, headSha: options.expectHead, toolRevision: deps.toolRevision });
  if (mismatch !== null) throw new RefusalError(mismatch, "artifact-mismatch");
  // runReview() holds the event to the policy's mode by itself. commentOnly is the review command's flag, which
  // also lets a COMMENT onto a pull request that is not open, and phase B refuses one in every mode.
  return runReview({ ...deps, source: pinnedSource(deps.source, artifact), runner: new ArtifactRunner(artifact.result) }, { commentOnly: false });
}

// What the command prints, and all the hub may pass on. Every field is one code computed or checked: a fixed
// code, an event name, a number or a commit SHA. No text of the file, the model or GitHub is in it.
export interface PhaseBReport {
  status: "posted" | "refused";
  // A RefusalCode, or the code of a thrown RefusalError. Null when a review was posted.
  code: string | null;
  // What was posted. On a refusal, what would have been, or COMMENT when the refusal was thrown.
  event: ReviewEvent;
  computedEvent: ReviewEvent;
  counts: Record<Severity, number>;
  reviewId: number | null;
  headSha: string;
}

function countsOf(severities: readonly Severity[]): Record<Severity, number> {
  const counts = [...SEVERITY_SET].map((severity) => [severity, severities.filter((found) => found === severity).length]);
  return Object.fromEntries(counts) as Record<Severity, number>;
}

export function phaseBReport(outcome: ReviewOutcome): PhaseBReport {
  // Only a run without a poster ends as anything else, and phase B always has one.
  if (outcome.status !== "posted" && outcome.status !== "refused") throw new Error("phase B ended with neither a post nor a refusal");
  return {
    status: outcome.status,
    code: outcome.refusalCode,
    event: outcome.event,
    computedEvent: outcome.computedEvent,
    counts: countsOf(outcome.severities),
    reviewId: outcome.posted?.id ?? null,
    headSha: outcome.headSha,
  };
}

// The same shape for a refusal that was thrown. Nearly all come before an event is computed. The ones from
// the last look at the pull request (base-changed, visibility-changed, not-open) come after, and the event
// and counts are not carried over. COMMENT is the event of a review that judged nothing, and the head is the
// one the caller asked for.
export function thrownRefusalReport(code: string, expectHead: string): PhaseBReport {
  return { status: "refused", code, event: "COMMENT", computedEvent: "COMMENT", counts: countsOf([]), reviewId: null, headSha: expectHead };
}
