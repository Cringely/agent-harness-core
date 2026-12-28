// What the hub (hub.ts) decides and prints (#146), as pure functions: whether a pull request gets a model
// run, whether what a phase printed is an answer, and the one line a coordinator reads for each pull request.
//
// A phase reads text an attacker may have written, so its output is untrusted. It counts only when it is
// exactly the phase's contract: these keys, these types, values from closed lists and the exit code that goes
// with them. Anything else is null, which the hub reports as a failed phase. So no text of a pull request, a
// model or GitHub can reach the coordinator through a line. The line itself is read back here by the same
// rules, for the tool that merges on it.

import { hasExactKeys, isPlainObject } from "./findings";
import { hasRepeatedKey } from "./hub-config";
import type { PhaseBReport } from "./phase-b";
import { PHASE_REFUSAL_CODES, SEVERITY_SET, SHA_RE, WRONG_BOT_USER, type PhaseRefusalCode, type ReviewEvent, type Severity } from "./types";

export interface CandidateFacts {
  state: string;
  draft: boolean;
  baseRef: string;
  defaultBranch: string;
  // Null when the head repository was deleted.
  headRepoId: number | null;
  repoId: number;
  headSha: string;
  // Why required checks do not count as passed, from bindRequiredChecks().
  ci: { failed: string[]; incomplete: string[] };
  appReviewedHead: boolean;
  recordedRefusal: boolean;
  capReached: boolean;
}

export const SKIP_CODES = [
  "not-open",
  "draft",
  "base-not-default",
  "fork",
  "recorded-refusal",
  "already-reviewed",
  "ci-failed",
  "ci-pending-or-unbound",
  "daily-cap",
] as const;
export type SkipCode = (typeof SKIP_CODES)[number];

// In the order of SKIP_CODES. The cap comes last, so a capped repository still shows what else holds each of
// its pull requests back.
export function decideCandidate(facts: CandidateFacts): { candidate: true } | { candidate: false; code: SkipCode } {
  const skip = (code: SkipCode) => ({ candidate: false, code }) as const;
  if (facts.state !== "open") return skip("not-open");
  if (facts.draft) return skip("draft");
  if (facts.baseRef !== facts.defaultBranch) return skip("base-not-default");
  if (facts.headRepoId !== facts.repoId) return skip("fork");
  if (facts.recordedRefusal) return skip("recorded-refusal");
  if (facts.appReviewedHead) return skip("already-reviewed");
  if (facts.ci.failed.length > 0) return skip("ci-failed");
  if (facts.ci.incomplete.length > 0) return skip("ci-pending-or-unbound");
  if (facts.capReached) return skip("daily-cap");
  return { candidate: true };
}

// How a child ended. The exit code is null when the hub ended it, for its time or its output.
export interface ChildEnd {
  exitCode: number | null;
  stdout: string;
}

function onlyObject(stdout: string, keys: readonly string[]): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stdout);
    // JSON.parse keeps the last of two repeated keys without a word. The check is in here because it walks
    // the value, and nesting deep enough overflows the stack.
    return isPlainObject(value) && hasExactKeys(value, keys) && !hasRepeatedKey(stdout, value) ? value : null;
  } catch {
    return null;
  }
}

const isPhaseCode = (value: unknown): value is PhaseRefusalCode => (PHASE_REFUSAL_CODES as readonly unknown[]).includes(value);
const isEvent = (value: unknown): value is ReviewEvent => value === "APPROVE" || value === "REQUEST_CHANGES" || value === "COMMENT";
const isWhole = (value: unknown, from: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= from;

function isCounts(value: unknown): value is Record<Severity, number> {
  return isPlainObject(value) && hasExactKeys(value, [...SEVERITY_SET]) && Object.values(value).every((count) => isWhole(count, 0));
}

export function parsePhaseA({ exitCode, stdout }: ChildEnd): { status: "artifact" } | { status: "refused"; code: PhaseRefusalCode } | null {
  if (exitCode === 0) return onlyObject(stdout, ["status"])?.status === "artifact" ? { status: "artifact" } : null;
  if (exitCode !== 2) return null;
  const line = onlyObject(stdout, ["status", "code"]);
  return line?.status === "refused" && isPhaseCode(line.code) ? { status: "refused", code: line.code } : null;
}

type PostedReport = PhaseBReport & { status: "posted"; code: null; reviewId: number };
type RefusedReport = PhaseBReport & { status: "refused"; code: PhaseRefusalCode; reviewId: null };

export function parsePhaseB(
  { exitCode, stdout }: ChildEnd,
  expectHead: string,
): PostedReport | RefusedReport | { status: "error"; code: typeof WRONG_BOT_USER } | null {
  if (exitCode === 1) {
    const error = onlyObject(stdout, ["status", "code"]);
    return error?.status === "error" && error.code === WRONG_BOT_USER ? { status: "error", code: WRONG_BOT_USER } : null;
  }
  const line = onlyObject(stdout, ["status", "code", "event", "computedEvent", "counts", "reviewId", "headSha"]);
  if (line === null) return null;
  const { status, code, event, computedEvent, counts, reviewId } = line;
  if (!isEvent(event) || !isEvent(computedEvent) || !isCounts(counts) || line.headSha !== expectHead) return null;
  // runReview (pipeline.ts) posts the computed event or lowers it to COMMENT, so it never reports this.
  if (event === "APPROVE" && computedEvent !== "APPROVE") return null;
  const common = { event, computedEvent, counts, headSha: expectHead };
  if (exitCode === 0 && status === "posted" && code === null && isWhole(reviewId, 1)) return { status, code, reviewId, ...common };
  if (exitCode === 2 && status === "refused" && isPhaseCode(code) && reviewId === null) return { status, code, reviewId, ...common };
  return null;
}

// Every code a line can carry, by its status.
const LINE_CODES = {
  skipped: [...SKIP_CODES, "unreadable"],
  refused: [...PHASE_REFUSAL_CODES, "not-installed", "repo-name"],
  error: ["phase-a-failed", "phase-b-failed", "installation", "unreadable", WRONG_BOT_USER],
} as const;
export type UnpostedStatus = keyof typeof LINE_CODES;
export type LineCode = (typeof LINE_CODES)[UnpostedStatus][number];

export interface PostedLine {
  repo: string;
  pr: number;
  head: string;
  status: "posted";
  code: null;
  // What was posted. No other status has these three, so an event here is always one GitHub has.
  event: ReviewEvent;
  counts: Record<Severity, number>;
  reviewId: number;
}

export interface UnpostedLine {
  repo: string;
  // Null on a line about the repository itself, which could not be read or is not in the installation.
  pr: number | null;
  // The head the line is about. Null when it was not read.
  head: string | null;
  status: UnpostedStatus;
  code: LineCode;
  event: null;
  counts: null;
  reviewId: null;
}

export type HubLine = PostedLine | UnpostedLine;

export function formatHubLine({ repo, pr, head, status, code, event, counts, reviewId }: HubLine): string {
  return JSON.stringify({ repo, pr, head, status, code, event, counts, reviewId });
}

const isUnposted = (status: unknown): status is UnpostedStatus => typeof status === "string" && Object.hasOwn(LINE_CODES, status);
const isCodeOf = (status: UnpostedStatus, code: unknown): code is LineCode => (LINE_CODES[status] as readonly unknown[]).includes(code);

// The one line a `pr` run with --expect-head prints, or null for anything else. The exit code is the
// caller's to judge: when the store cannot be closed, a run that posted exits 2 behind its line.
export function parseHubLine(stdout: string, asked: { repo: string; pr: number; head: string }): HubLine | null {
  const text = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  const line = /[\r\n]/.test(text) ? null : onlyObject(text, ["repo", "pr", "head", "status", "code", "event", "counts", "reviewId"]);
  if (line === null || line.repo !== asked.repo || line.pr !== asked.pr) return null;
  const { head, status, code, event, counts, reviewId } = line;
  if (status === "posted") {
    return head === asked.head && code === null && isEvent(event) && isCounts(counts) && isWhole(reviewId, 1) ? { ...asked, status, code, event, counts, reviewId } : null;
  }
  if (!isUnposted(status) || !isCodeOf(status, code) || event !== null || counts !== null || reviewId !== null) return null;
  const unposted = { ...asked, status, code, event, counts, reviewId };
  if (head === null || head === asked.head) return { ...unposted, head };
  // The refusal that says the head is another one names that one.
  return code === "expect-head" && typeof head === "string" && SHA_RE.test(head) ? { ...unposted, head } : null;
}
