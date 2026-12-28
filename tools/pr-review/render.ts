// Renders the public review body. Everything a model wrote, every changed-file path and every
// verification reason goes through fenced(), because the body is posted under the App's name and
// that text was shaped by whoever opened the pull request. Inside a fence GitHub renders no links,
// images, HTML, mentions or issue references. What renders outside a fence is template text plus
// values this file checks itself: event names, validated enums, counts, SHAs and plain identifiers.
//
// The body's last line is the provenance line, in one fixed form. parseProvenance() reads it back, and
// a deployer decides from it which head and base were reviewed (#146), so no other line may read like it.

import { DOCS_VERDICT_FORMS } from "./docs-verdict";
import { canon } from "./identity";
import { LINE_BREAK } from "./prompt";
import { CONFIDENCE_SET, LOAD_BEARING_SET, RefusalError, SEVERITY_SET, SHA_RE, UNSAFE_CHARS, type Finding, type ReviewEvent, type ReviewerOutput, type Verification } from "./types";

export const MAX_FIELD_CHARS = 1_500;
export const MAX_RENDERED_FINDINGS = 25;
// GitHub caps a review body at 65,536 characters; the margin absorbs template text.
export const MAX_BODY_CHARS = 60_000;

const IDENTIFIER_RE = /^[A-Za-z0-9._\-\[\]]+$/;
// The three literals ReviewEvent allows (types.ts:34) and the three Verification.state allows
// (types.ts:37), restated at runtime because a type annotation enforces nothing once bun skips
// type-checking (global constraints: "A type annotation enforces nothing").
const REVIEW_EVENTS: ReadonlySet<string> = new Set(["APPROVE", "REQUEST_CHANGES", "COMMENT"]);
const VERIFICATION_STATES: ReadonlySet<string> = new Set(["passed", "failed", "incomplete"]);
// Every character a basis string from computeEvent (verdict.ts) actually uses: lowercase letters,
// digits, space, comma, apostrophe, and the parentheses around "finding(s)". Excludes backtick,
// @, #, <, [ and newline, so basis stays safe to render outside a fence unescaped.
const BASIS_RE = /^[a-z0-9 (),']*$/;

export const PROVENANCE_LINE_RE =
  /^Provenance: head ([0-9a-f]{40}), base ([0-9a-f]{40}), reviewer ([A-Za-z0-9._\-\[\]]+), tool revision ([0-9a-f]{40})$/;
// What a line must not look like anywhere else: the word and a colon, with only signs and spaces in
// front. Wider than the line itself, so a near copy is caught too.
export const PROVENANCE_FORM_RE = /^[^A-Za-z0-9\n]*provenance\s*:/im;
const MARKDOWN_MARKS = /[*_`~\\]/g;

// Drops every tag, a tag inside another tag included, in one pass over the text. Replacing by pattern
// takes a pass for each level of nesting, which is quadratic on a hostile line.
// A tag holding the word stays. Cutting a long line can remove its closing bracket, and the word would
// then show in the body after this had passed the whole line.
function withoutTags(text: string): string {
  const kept: string[] = [];
  let opens: number[] = [];
  for (const char of text) {
    if (char === "<") opens.push(kept.length);
    kept.push(char);
    if (char !== ">" || opens.length === 0) continue;
    const open = opens.pop()!;
    if (/provenance/i.test(kept.slice(open).join(""))) opens = [];
    else kept.length = open;
  }
  return kept.join("");
}

// Checked as written too, because folding can hide the form: it turns a circled number into a digit.
function lineHasProvenanceForm(line: string): boolean {
  const plain = withoutTags(canon(line).replace(MARKDOWN_MARKS, ""));
  return PROVENANCE_FORM_RE.test(line) || PROVENANCE_FORM_RE.test(plain);
}

// Whether any line of the text could be read as the provenance line. The text is checked a second time
// as sanitize() leaves it, because dropping a character can join two halves into the word. Lookalike
// letters and signs, a list number in front and HTML entities are not caught (README, "Limits").
export function hasProvenanceForm(text: string): boolean {
  return [text, sanitize(text, Infinity)].some((view) => view.split(LINE_BREAK).some(lineHasProvenanceForm));
}

// Reads the provenance line back from a posted body, or null when the body is not exactly one such line
// at its end and nothing like it before. Every caller must treat null as "not reviewed".
export function parseProvenance(body: string): { head: string; base: string; reviewer: string; toolRevision: string } | null {
  // The body comes from an API, where a review can have none.
  if (typeof body !== "string") return null;
  const lines = body.split(/\r?\n/);
  while (lines.length > 0 && /^[ \t]*$/.test(lines.at(-1)!)) lines.pop();
  const match = PROVENANCE_LINE_RE.exec(lines.pop() ?? "");
  if (match === null || hasProvenanceForm(lines.join("\n"))) return null;
  return { head: match[1]!, base: match[2]!, reviewer: match[3]!, toolRevision: match[4]! };
}

export interface RenderInput {
  event: ReviewEvent;
  computedEvent: ReviewEvent;
  basis: string;
  eventNote: string | null;
  output: ReviewerOutput | null;
  reviewerFailure: string | null;
  verification: Verification;
  headSha: string;
  baseSha: string;
  reviewerModel: string;
  reviewerTools: readonly string[];
  toolRevision: string;
  toolDirty: boolean;
  changedFiles: readonly string[];
  // The pull request body's Docs verdict line (docs-verdict.ts), exactly as matched, or null when
  // none qualified. Attacker-supplied text like every other pull-request string, so it renders
  // through fenced() below rather than outside a fence.
  docsVerdictLine: string | null;
  // The policy's docsVerdictLine. Only a literal false leaves the section out.
  docsVerdictEnabled: boolean;
}

export function sanitize(text: string, maxChars: number = MAX_FIELD_CHARS): string {
  const cleaned = text.replace(/\r\n?/g, "\n").replace(UNSAFE_CHARS, "");
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}\n[truncated]` : cleaned;
}

// The fence is one backtick longer than the longest run in the content, so no content line can
// close it.
export function fenced(text: string): string {
  const clean = sanitize(text);
  const longest = (clean.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${clean}\n${fence}`;
}

// For text the pull request's author wrote: file names and the Docs verdict line, which code quotes, and a
// finding's path and the observed instructions, in which the model repeats it. A line in the provenance
// form gets a word in front, which takes it out of the form. Refusing instead would let an author stop the
// review of a pull request, with nothing posted to show it, by putting the form where one of these picks it
// up. The model's own prose (summary, title, detail) is refused instead (pipeline.ts), as the spec says.
function markProvenanceForm(text: string): string {
  return sanitize(text, Infinity)
    .split(LINE_BREAK)
    .map((part) => (lineHasProvenanceForm(part) ? `quoted: ${part}` : part))
    .join("");
}

// Severity and confidence are validated once, for every finding, in renderReviewBody before any
// section slices its list (Minor 1). Re-checking here too left the top-level check's confidence
// half unpinned: either copy alone still caught the position-1 test case (re-review, New Breakage
// 1), so this function trusts its caller rather than re-attacking the same finding twice.
function findingBlock(index: number, finding: Finding, changed: ReadonlySet<string>): string {
  const pathLine =
    finding.path === ""
      ? ""
      : changed.has(finding.path)
        ? `path: ${finding.path}\n`
        : `path (not among the changed files): ${finding.path}\n`;
  return [
    `**${index}. ${finding.severity}** (confidence: ${finding.confidence})`,
    "",
    fenced(`${markProvenanceForm(pathLine)}${finding.title}\n\n${finding.detail}`),
  ].join("\n");
}

function findingsSection(heading: string, findings: readonly Finding[], changed: ReadonlySet<string>, limit: number = MAX_RENDERED_FINDINGS): string {
  const lines = [`#### ${heading} (${findings.length})`];
  if (findings.length === 0) lines.push("", "None.");
  findings.slice(0, limit).forEach((finding, i) => lines.push("", findingBlock(i + 1, finding, changed)));
  if (findings.length > limit) lines.push("", `${findings.length - limit} more omitted from this body.`);
  return lines.join("\n");
}

export function renderReviewBody(input: RenderInput): string {
  if (typeof input.headSha !== "string" || !SHA_RE.test(input.headSha)) {
    throw new Error("headSha must be a 40-character lowercase hex SHA");
  }
  if (typeof input.baseSha !== "string" || !SHA_RE.test(input.baseSha)) {
    throw new Error("baseSha must be a 40-character lowercase hex SHA");
  }
  if (typeof input.toolRevision !== "string" || !SHA_RE.test(input.toolRevision)) {
    throw new Error("toolRevision must be a 40-character lowercase hex SHA");
  }
  if (
    typeof input.reviewerModel !== "string" ||
    !IDENTIFIER_RE.test(input.reviewerModel) ||
    !Array.isArray(input.reviewerTools) ||
    // Array.from over the array's default iterator visits every index, including a hole, as
    // undefined; every() alone would skip a hole outright (HasProperty is false there), letting a
    // sparse array pass and render as a shortened tool list.
    !Array.from(input.reviewerTools).every((tool) => typeof tool === "string" && IDENTIFIER_RE.test(tool))
  ) {
    throw new Error("the reviewer model id and tool names must be plain identifiers");
  }
  if (!REVIEW_EVENTS.has(input.event)) throw new Error("event must be one of APPROVE, REQUEST_CHANGES, COMMENT");
  if (!REVIEW_EVENTS.has(input.computedEvent)) {
    throw new Error("computedEvent must be one of APPROVE, REQUEST_CHANGES, COMMENT");
  }
  if (!VERIFICATION_STATES.has(input.verification.state)) {
    throw new Error("verification.state must be one of passed, failed, incomplete");
  }
  if (typeof input.basis !== "string" || !BASIS_RE.test(input.basis)) {
    throw new Error("basis contains a character outside computeEvent's output set");
  }
  if (input.docsVerdictLine !== null && typeof input.docsVerdictLine !== "string") {
    throw new Error("docsVerdictLine must be a string or null");
  }
  if (input.output !== null) {
    for (const finding of input.output.findings) {
      if (!SEVERITY_SET.has(finding.severity) || !CONFIDENCE_SET.has(finding.confidence)) {
        throw new Error("a finding reached the renderer without passing validation");
      }
    }
  }
  const changed = new Set(input.changedFiles);

  const header = ["### Automated review (#120)", "", `**Event:** ${input.event}`, `**Basis:** ${input.basis}`];
  if (input.event !== input.computedEvent) {
    header.push(
      `**Computed event, not posted:** ${input.computedEvent}`,
      "",
      "**Why it was lowered:**",
      "",
      fenced(input.eventNote ?? "no reason recorded"),
    );
  }

  const verification = [`#### Verification: ${input.verification.state}`];
  if (input.verification.reasons.length > 0) verification.push("", fenced(markProvenanceForm(input.verification.reasons.join("\n"))));

  // #217: code-authored, never the model. The matched line is quoted verbatim so a later body
  // edit cannot change what this review evaluated (body edits do not dismiss an approval); a
  // missing line renders a code-authored notice naming the two forms it looked for.
  const docsVerdict =
    input.docsVerdictLine === null
      ? ["#### Docs verdict", "", "No Docs verdict line found. Expected one of:", "", fenced(DOCS_VERDICT_FORMS.join("\n"))].join("\n")
      : ["#### Docs verdict", "", fenced(markProvenanceForm(input.docsVerdictLine))].join("\n");

  const required: string[] = [header.join("\n"), verification.join("\n")];
  if (input.docsVerdictEnabled !== false) required.push(docsVerdict);
  const optional: Array<{ name: string; text: string }> = [];
  const atFloor = (input.output?.findings ?? []).filter((finding) => LOAD_BEARING_SET.has(finding.severity));
  const floorSection = (limit?: number) => findingsSection("Findings at or above the severity floor", atFloor, changed, limit);

  if (input.output === null) {
    required.push(["#### Reviewer output: unavailable", "", fenced(input.reviewerFailure ?? "no reason recorded")].join("\n"));
  } else {
    const { output } = input;
    required.push(floorSection());
    const observed = [`#### Instruction-shaped content the reviewer observed (${output.observed_instructions.length})`];
    output.observed_instructions.slice(0, MAX_RENDERED_FINDINGS).forEach((item) => observed.push("", fenced(markProvenanceForm(`path: ${item.path}\n${item.excerpt}`))));
    optional.push(
      {
        name: "Findings below the floor",
        text: findingsSection(
          "Findings below the floor: they stay in this comment and do not withhold approval",
          output.findings.filter((f) => !LOAD_BEARING_SET.has(f.severity)),
          changed,
        ),
      },
      { name: "Observed instructions", text: observed.join("\n") },
      { name: "Reviewer summary", text: ["#### Reviewer summary", "", fenced(output.summary)].join("\n") },
    );
  }

  const footer = [
    "---",
    `The event is computed by code from finding severities and CI results on the head commit. The reviewing model ran with tools [${input.reviewerTools.join(", ")}] and cannot post, approve, or read anything outside its prompt.`,
    ...(input.toolDirty ? ["The reviewer ran from the tool revision below with uncommitted changes."] : []),
    `Provenance: head ${input.headSha}, base ${input.baseSha}, reviewer ${input.reviewerModel}, tool revision ${input.toolRevision}`,
  ].join("\n");

  const assemble = () => [...required, ...optional.map((section) => section.text), footer].join("\n\n");
  let body = assemble();
  for (let i = optional.length - 1; i >= 0 && body.length > MAX_BODY_CHARS; i--) {
    optional[i] = { name: optional[i]!.name, text: `_${optional[i]!.name} omitted: the review body reached its length cap._` };
    body = assemble();
  }
  // Findings at the floor give way last, from the end of the list. The fence lines around a field of nothing
  // but backticks triple its length, so 25 such findings are longer than GitHub accepts, and a body that
  // cannot be posted would leave the pull request with no review.
  for (let limit = Math.min(atFloor.length, MAX_RENDERED_FINDINGS); body.length > MAX_BODY_CHARS && limit > 0; ) {
    required[required.length - 1] = floorSection(--limit);
    body = assemble();
  }
  // Only a value code wrote, such as an endless tool list, can still be too long.
  if (body.length > MAX_BODY_CHARS) throw new Error("the review body exceeds its length cap with every finding and optional section omitted");
  // The last check on every string above, the model's included. A body the deployer cannot read is not posted.
  if (parseProvenance(body) === null) {
    throw new RefusalError("the review body carries a second line in the provenance form; nothing was posted");
  }
  return body;
}
