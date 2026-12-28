// One review, end to end. The order is the contract:
//   posting preconditions (when posting: an account email to scan for, a clean reviewer checkout)
//   -> snapshot -> verification (code) -> model run (tool-less) -> validation (code)
//   -> event (code, from severities and verification only) -> lowering to COMMENT, when the caller or
//      the policy's mode asks for it
//   -> refusal when the model's own prose reads like the body's provenance line (render.ts)
//   -> rendered body -> identity scan (rendered body and every untruncated model-written string)
//   -> for a public repository, the public-repository scan of the same text (public-scan.ts)
//   -> when posting: refusal when the pull request was not open -> check of the pull request (head, base,
//      visibility and whether it is still open) -> refusal when the App already reviewed this head
//   -> the same check once more, because listing the reviews takes time -> post pinned to the head.
// Nothing here reads a model-written string except to hand it to the renderer, which fences it, to
// scan it for identifying strings, and to return the validated findings in the outcome. The reason of
// a failed run is held to the same scans, because in phase B it comes from a file (model-run.ts).

import { findDocsVerdictLine } from "./docs-verdict";
import { validateReviewerOutput } from "./findings";
import { findIdentityHits, type IdentityDecl } from "./identity";
import { LocalGitSource } from "./local-source";
import { buildPrompt } from "./prompt";
import { findPublicScanHits, type PublicScan } from "./public-scan";
import { hasProvenanceForm, renderReviewBody } from "./render";
import { HIDDEN_FILES_NOTE } from "./tool-state";
import {
  RefusalError,
  type Finding,
  type PostedReview,
  type PrSource,
  type RefusalCode,
  type RepoPolicy,
  type ReviewEvent,
  type ReviewPoster,
  type ReviewerOutput,
  type ReviewerRunner,
  type Severity,
  type Verification,
} from "./types";
import { computeEvent, verificationOf } from "./verdict";

export interface ReviewDeps {
  source: PrSource;
  runner: ReviewerRunner;
  poster: ReviewPoster | null;
  identity: IdentityDecl;
  // Whether the identity scan resolved the claude CLI's own account email (identity.ts,
  // loadIdentity().accountEmail), never derived from identity.emails: an identity-file email does
  // not stand in for the address the CLI actually hands the reviewing model (F3, A8.1).
  accountEmail: boolean;
  toolRevision: string;
  toolDirty: boolean;
  // #318: the reviewed repository's own required checks and workflow path (hub-config.ts).
  policy: RepoPolicy;
  // #146: what a review of a public repository is scanned for before it is posted. Null when the
  // caller was given none, and then a public repository is refused.
  publicScan: PublicScan | null;
  // #146: the App's own account, whose earlier review of a head stops a second one. Used only when posting.
  botUserId: number;
}

export interface ReviewOptions {
  commentOnly: boolean;
  // #155: the head the caller means to review, when it knows one -- a wrapper's own earlier
  // snapshot, an operator-copied PR head. Checked against the fetched snapshot before the model
  // runs (see runReview); a mismatch refuses. Optional so a caller that never supplies it (every
  // caller before #155) sees byte-identical behaviour; null and undefined both mean "no
  // expectation, skip the check".
  expectHead?: string | null;
}

export interface ReviewOutcome {
  status: "posted" | "dry-run" | "refused";
  refusal: string | null;
  // Set exactly when status is "refused".
  refusalCode: RefusalCode | null;
  event: ReviewEvent;
  computedEvent: ReviewEvent;
  basis: string;
  verification: Verification;
  severities: Severity[];
  findings: Finding[];
  observedInstructionCount: number;
  reviewerOk: boolean;
  reviewerFailure: string | null;
  reviewerDiagnostic: string | null;
  headSha: string;
  body: string;
  posted: PostedReview | null;
}

export async function runReview(deps: ReviewDeps, options: ReviewOptions): Promise<ReviewOutcome> {
  // Posting preconditions, checked before any read or model run, strict on both booleans (I4): a
  // missing or non-boolean value takes the refusing branch rather than being coerced by truthiness.
  // The claude CLI gives the model the logged-in account's email (captured 2026-09-11), so a scan
  // that never resolved that address could not catch the identifying string the model is known to
  // see. And a posted review must trace to committed reviewer code, so a checkout carrying
  // uncommitted edits cannot post (coordinator ruling, 2026-09-11). A dry run publishes nothing and
  // is allowed either way.
  // T8-3: both fields are checked, not accountEmail alone. accountEmail says the CLI's account
  // state resolved an address; identity.emails is the list the scan actually runs against. The two
  // agree whenever loadIdentity built both (identity.ts folds the account email into emails), but
  // ReviewDeps is a plain object a caller can construct by hand, so this stays a real check rather
  // than trusting that agreement. An identity-file email never substitutes for either (F3): it is
  // not the address the claude CLI hands the reviewing model, so declaring one does not clear this.
  if (deps.poster !== null && (deps.accountEmail !== true || deps.identity.emails.length === 0)) {
    throw new RefusalError(
      "refusing to post: the identity scan has no account email to scan for; log in to the claude CLI so its account state names an email address",
      "identity",
    );
  }
  if (deps.poster !== null && deps.toolDirty !== false) {
    throw new RefusalError(`refusing to post: the reviewer's checkout has uncommitted changes, so the review would not trace to committed code. ${HIDDEN_FILES_NOTE}`, "tool-dirty");
  }
  const snapshot = await deps.source.snapshot();

  // #155: checked case-sensitively right after the fetch, before verification or the model run,
  // so a mismatched head costs nothing. This is one of #155's two checks; the other is the
  // existing currentHeadSha() re-check immediately before postReview below, which already
  // re-verifies this same snapshot.headSha right before it is used to post.
  if (options.expectHead != null && options.expectHead !== snapshot.headSha) {
    throw new RefusalError(
      `refusing to review: the pull request's head is ${snapshot.headSha}, not the expected ${options.expectHead}; nothing was posted, so re-check and run again`,
      "expect-head",
    );
  }

  // #318: defence in depth behind cli.ts, which builds the policy and the source from one --repo.
  // Skipped only for a dry run from the local source, whose snapshot names its repository "local"
  // and which can post nothing. Keyed on the source's class and the absent poster, not on a
  // snapshot field, since every snapshot field is whatever the source returned. In API mode
  // snapshot.repo is github.ts's own options.repo, which it has already required GitHub's head
  // repository full_name to equal byte for byte. The base repository's full_name is not fetched,
  // so that is what this compares against. The message names neither repository, since it can
  // reach stdout under --json.
  if (!(deps.poster === null && deps.source instanceof LocalGitSource) && snapshot.repo !== deps.policy.repo) {
    throw new RefusalError(
      "refusing to review: the verification policy is not the one for the repository this pull request is in; nothing was posted",
      "wrong-repo",
    );
  }

  const verification = verificationOf(snapshot, deps.policy);

  // #146: only a literal false says private (the strict-boolean rule above).
  const isPublic = snapshot.isPublic !== false;
  const publicScan = deps.publicScan ?? null;
  const scanMissing = isPublic && publicScan === null;

  let output: ReviewerOutput | null = null;
  let reviewerFailure: string | null = null;
  let reviewerDiagnostic: string | null = null;
  let model = "none";
  let tools: string[] = [];
  if (scanMissing) {
    // Refused below. The model does not run for a review that cannot be posted.
    reviewerFailure = "the repository is public and no term list was given, so no model review ran";
  } else if (snapshot.diff === null) {
    reviewerFailure = "the pull request diff was unavailable, so no model review ran";
  } else if (Buffer.byteLength(snapshot.diff, "utf8") > deps.policy.maxDiffBytes) {
    reviewerFailure = "the diff exceeds the review size cap, so no model review ran";
  } else {
    const run = await deps.runner.run(buildPrompt(snapshot));
    if (!run.ok) {
      reviewerFailure = run.reason;
      reviewerDiagnostic = run.diagnostic ?? null;
    } else {
      // F15: the model and tools that ran are recorded before validation, so a footer reporting a
      // validation failure still names the model that produced the rejected output.
      model = run.model;
      tools = run.tools;
      const validated = validateReviewerOutput(run.output);
      if (validated.ok) {
        output = validated.value;
      } else {
        reviewerFailure = `the reviewer's output failed validation: ${validated.reason}`;
      }
    }
  }

  const findings = output === null ? [] : output.findings;
  const severities = findings.map((finding) => finding.severity);
  const computed = computeEvent({ reviewerOk: output !== null, severities, verification });

  // The only adjustment, and it can only lower the event. Strict on commentOnly (A8.3/I4): anything
  // other than the literal `false` takes the safer COMMENT branch, the same reasoning as the
  // toolDirty and isOpen checks below. The policy's mode is read here as well, whatever the caller
  // passed, so no caller can post more than a COMMENT for a repository the operator has not set to "post".
  const event: ReviewEvent = options.commentOnly === false && deps.policy.mode === "post" ? computed.event : "COMMENT";
  const eventNote = event !== computed.event ? "this run was limited to COMMENT reviews (--comment-only, or the repository's comment-only mode)" : null;

  const observedInstructionCount = output?.observed_instructions.length ?? 0;

  const outcome = (
    status: ReviewOutcome["status"],
    refused: { code: RefusalCode; reason: string } | null,
    posted: PostedReview | null,
    outBody: string,
    outFindings: Finding[],
    outDiagnostic: string | null,
    outVerification: Verification = verification,
    outFailure: string | null = reviewerFailure,
  ): ReviewOutcome => ({
    status,
    refusal: refused?.reason ?? null,
    refusalCode: refused?.code ?? null,
    event,
    computedEvent: computed.event,
    basis: computed.basis,
    verification: outVerification,
    severities,
    findings: outFindings,
    observedInstructionCount,
    reviewerOk: output !== null,
    reviewerFailure: outFailure,
    reviewerDiagnostic: outDiagnostic,
    headSha: snapshot.headSha,
    body: outBody,
    posted,
  });

  // A8.6/F1/T8-1: nothing carried into a refused outcome survives, model-written or not, so a
  // refused run stays reportable (--json, a results file, a status message) without
  // republishing what it caught. reviewerDiagnostic is blanked on every such refusal, not
  // only when it was itself the hit, for the same reason body and findings are: any of them
  // could be the one that leaked. The verification reasons go too, because they quote file names the
  // pull request's author chose, and so does the reason of a failed run. Only hit-class labels,
  // severities, counts, event names and the verification state remain.
  const refuseBlanked = (code: RefusalCode, reason: string): ReviewOutcome => {
    const blanked = findings.map((finding) => ({ ...finding, path: "", title: "", detail: "" }));
    return outcome("refused", { code, reason }, null, "", blanked, null, { state: verification.state, reasons: [] }, null);
  };

  if (scanMissing) {
    return refuseBlanked("public-scan-unavailable", "the repository is public and no term list was given to check the review against; nothing was posted");
  }

  // A8.4/T8-1: render.ts truncates every field to MAX_FIELD_CHARS, keeps only the first
  // MAX_RENDERED_FINDINGS findings, and can omit whole optional sections once the body nears its
  // length cap, so an address past any of those cuts survives in the outcome (findings, --json,
  // results files, later PR text) unscanned if only the rendered body is checked. Every
  // model-written string the outcome can carry, untruncated, is scanned alongside the body; a hit
  // anywhere takes the refusal path. reviewerDiagnostic is not model-written, but it is claude CLI
  // stderr (runner.ts), which can carry a path, and it reaches the same outcome, so it is scanned
  // and blanked the same way rather than trusted as safe by origin.
  const modelStrings: string[] = [];
  if (output !== null) {
    modelStrings.push(output.summary);
    for (const finding of output.findings) modelStrings.push(finding.path, finding.title, finding.detail);
    for (const instruction of output.observed_instructions) modelStrings.push(instruction.path, instruction.excerpt);
  }
  // #146: a deployer reads which head and base were reviewed from the body's last line, so no prose the
  // model wrote may read like that line. Checked on the whole strings, before they are cut and rendered. A
  // finding's path and the observed instructions repeat the pull request's own text, so render.ts marks them.
  const prose = output === null ? [reviewerFailure ?? ""] : [output.summary, ...output.findings.flatMap((finding) => [finding.title, finding.detail])];
  if (prose.some(hasProvenanceForm)) {
    return refuseBlanked("provenance-form", "text the reviewer wrote reads like the review's provenance line; nothing was posted");
  }

  const body = renderReviewBody({
    event,
    computedEvent: computed.event,
    basis: computed.basis,
    eventNote,
    output,
    reviewerFailure,
    verification,
    headSha: snapshot.headSha,
    baseSha: snapshot.baseSha,
    reviewerModel: model,
    reviewerTools: tools,
    toolRevision: deps.toolRevision,
    toolDirty: deps.toolDirty,
    changedFiles: snapshot.changedFiles,
    // #217: read straight from the snapshot's own body text, never from anything the model wrote.
    docsVerdictLine: findDocsVerdictLine(snapshot.body),
    docsVerdictEnabled: deps.policy.docsVerdictLine,
  });

  // As it came, besides in the body: the body drops a line separator, which can stand between two words of a name.
  if (reviewerFailure !== null) modelStrings.push(reviewerFailure);
  if (reviewerDiagnostic !== null) modelStrings.push(reviewerDiagnostic);
  const hits = [...new Set([...findIdentityHits(body, deps.identity), ...modelStrings.flatMap((text) => findIdentityHits(text, deps.identity))])];
  if (hits.length > 0) {
    return refuseBlanked("identity-hit", `the review body carries identifying strings (${hits.join(", ")}); nothing was posted`);
  }
  if (isPublic && publicScan !== null) {
    const publicHits = [...new Set([body, ...modelStrings].flatMap((text) => findPublicScanHits(text, publicScan)))];
    if (publicHits.length > 0) {
      return refuseBlanked("public-scan-hit", `the review carries text the public-repository scan refuses (${publicHits.join(", ")}); nothing was posted`);
    }
  }
  if (deps.poster === null) return outcome("dry-run", null, null, body, findings, reviewerDiagnostic);
  // The exception is the review command's --comment-only flag alone. The policy's mode does not open it.
  if (snapshot.isOpen !== true && options.commentOnly !== true) {
    const reason = "the pull request is not open; only a review run with --comment-only may post to it";
    return outcome("refused", { code: "not-open", reason }, null, body, findings, reviewerDiagnostic);
  }
  // Whether GitHub would count an approval posted on a commit that is no longer the head was never tested,
  // and a REQUEST_CHANGES there could still block. Refusing avoids both.
  const { poster } = deps;
  const headMoved = async (): Promise<ReviewOutcome | null> => {
    if ((await poster.currentHeadSha()) === snapshot.headSha) return null;
    const reason = "the head commit moved while the review ran; nothing was posted, so run the review again";
    return outcome("refused", { code: "head-moved", reason }, null, body, findings, reviewerDiagnostic);
  };
  const movedDuringReview = await headMoved();
  if (movedDuringReview !== null) return movedDuringReview;
  // #146: one App review per head, so a run repeated by a second hub, or after a post whose answer was
  // lost, adds none. A COMMENT counts like any other review: a head that got one, for a failed model run
  // too, is reviewed again only after a new push, as the design has it. Only a literal false lets the
  // review through. Two runs that ask at the same moment can still both post.
  if ((await poster.appReviewExistsOnHead(deps.botUserId, snapshot.headSha)) !== false) {
    const reason = "the App already has a review on this head commit, and a head gets one; nothing was posted";
    return outcome("refused", { code: "already-reviewed", reason }, null, body, findings, reviewerDiagnostic);
  }
  // #146: asked again, because the listing above takes a request for every hundred reviews, and anyone who
  // can review can make it long. Nothing but the post follows this one.
  const movedDuringListing = await headMoved();
  if (movedDuringListing !== null) return movedDuringListing;
  const posted = await poster.postReview({ commitId: snapshot.headSha, event, body, botUserId: deps.botUserId });
  return outcome("posted", null, posted, body, findings, reviewerDiagnostic);
}
