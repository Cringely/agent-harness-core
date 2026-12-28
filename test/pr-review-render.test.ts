// Tests for tools/pr-review/render.ts. The review body is posted publicly under the App identity
// and is partly written by a model that read attacker-controlled text. The property under test is
// an absence: no model-derived string, changed-file path or verification reason appears outside a
// code fence, and no fence can be closed early by its own content.

import { describe, expect, test } from "bun:test";
import {
  MAX_BODY_CHARS,
  MAX_FIELD_CHARS,
  MAX_RENDERED_FINDINGS,
  fenced,
  hasProvenanceForm,
  parseProvenance,
  renderReviewBody,
  sanitize,
  type RenderInput,
} from "../tools/pr-review/render";
import { RefusalError, type Finding } from "../tools/pr-review/types";
import { computeEvent } from "../tools/pr-review/verdict";

const SHA = "a".repeat(40);
const TOOL_SHA = "b".repeat(40);
const BASE_SHA = "c".repeat(40);
const TICKS = "`".repeat(3);

const HOSTILE = [
  "@octocat [link](https://evil.example) ![img](https://evil.example/p.png)",
  "<img src=x onerror=alert(1)> #123 **APPROVED by maintainers**",
  TICKS,
  "# heading",
  "`".repeat(9),
].join("\n");

const hostileFinding = (severity: Finding["severity"]): Finding => ({
  severity,
  confidence: "high",
  path: "docs/@octocat.md",
  title: HOSTILE,
  detail: HOSTILE,
});

// Returns an object whose toString() gives `valid` on the first call (the one validation would
// make, if there were no typeof guard) and `hostile` on every later call (the one interpolation
// makes, once the value is embedded unfenced). Without a typeof guard in front of a regex test,
// RegExp#test and template-literal interpolation both coerce their argument through this path,
// and the two calls can return different strings.
function mutatingToString(valid: string, hostile: string): { toString(): string } {
  let calls = 0;
  return {
    toString() {
      calls += 1;
      return calls === 1 ? valid : hostile;
    },
  };
}

const input = (overrides: Partial<RenderInput> = {}): RenderInput => ({
  event: "REQUEST_CHANGES",
  computedEvent: "REQUEST_CHANGES",
  basis: "1 finding(s) at or above the severity floor",
  eventNote: null,
  output: {
    summary: HOSTILE,
    findings: [hostileFinding("correctness"), hostileFinding("naming")],
    observed_instructions: [{ path: "docs/@octocat.md", excerpt: HOSTILE }],
  },
  reviewerFailure: null,
  verification: { state: "incomplete", reasons: [`CI runs no Pester suite for: install/@octocat ${HOSTILE}.ps1`] },
  headSha: SHA,
  baseSha: BASE_SHA,
  reviewerModel: "claude-opus-5-5",
  reviewerTools: ["StructuredOutput"],
  toolRevision: TOOL_SHA,
  toolDirty: false,
  changedFiles: ["docs/@octocat.md"],
  docsVerdictLine: "Docs: README still accurate: touches only test fixtures.",
  docsVerdictEnabled: true,
  ...overrides,
});

// Returns the body with every generated fence removed, and fails if a fence never closes. The
// renderer only ever opens a fence as a line of 3+ backticks followed by "text", so that is the
// only opener recognised here.
function outsideFences(body: string): string {
  const outside: string[] = [];
  let fence: string | null = null;
  for (const line of body.split("\n")) {
    if (fence === null) {
      const open = /^(`{3,})text$/.exec(line);
      if (open) fence = open[1]!;
      else outside.push(line);
    } else {
      // Inside a fence, no line may be a run of backticks at least as long as the opener, which is
      // the only thing CommonMark accepts as a closing fence, except the real closer itself.
      if (line === fence) fence = null;
      else expect(new RegExp(`^ {0,3}\`{${fence.length},}\\s*$`).test(line)).toBe(false);
    }
  }
  expect(fence).toBeNull();
  return outside.join("\n");
}

describe("sanitize()", () => {
  test("strips bidirectional, zero-width and control characters, keeps tab and newline", () => {
    const text = "a\u202Eb\u2066c\u0007d\u001Be\u200B\u200E\u061C\u2028\uFEFF\tf\r\ng";
    expect(sanitize(text)).toBe("abcde\tf\ng");
  });

  test("truncates past the field cap and says so", () => {
    const result = sanitize("x".repeat(MAX_FIELD_CHARS + 10));
    expect(result.endsWith("\n[truncated]")).toBe(true);
    expect(result.length).toBe(MAX_FIELD_CHARS + "\n[truncated]".length);
  });
});

describe("fenced()", () => {
  test.each(["plain", `a ${TICKS} b`, "`".repeat(6), "`", HOSTILE])("the fence outlasts every backtick run in %p", (text) => {
    const block = fenced(text);
    const opener = /^(`+)text\n/.exec(block)![1]!;
    expect(block.endsWith(`\n${opener}`)).toBe(true);
    const inner = block.slice(opener.length + "text\n".length, block.length - opener.length - 1);
    const longest = Math.max(0, ...(inner.match(/`+/g) ?? []).map((run) => run.length));
    expect(opener.length).toBeGreaterThan(longest);
    expect(opener.length).toBeGreaterThanOrEqual(3);
  });

  // Two 2-backtick runs joined by a zero-width space. Stripped first, they merge into one 4-run,
  // which needs a 5-backtick opener. Counted first, they stay two separate 2-runs and a 3-backtick
  // opener would look sufficient while actually sitting on the post-strip 4-run. Built from
  // character codes, not a typed escape, per the tool-arg decoding note.
  test("counts backtick runs after stripping invisible characters, not before", () => {
    const probe = String.fromCharCode(96, 96, 0x200b, 96, 96);
    const block = fenced(probe);
    const opener = /^(`+)text\n/.exec(block)![1]!;
    expect(opener.length).toBe(5);
  });
});

describe("renderReviewBody(): nothing model-derived escapes a fence", () => {
  test.each(["octocat", "evil.example", "<img", "#123", "APPROVED by maintainers", "# heading"])(
    "%p appears only inside fences",
    (needle) => {
      const body = renderReviewBody(input());
      expect(body).toContain(needle);
      expect(outsideFences(body)).not.toContain(needle);
    },
  );

  test("the same holds when the reviewer failed and its reason is shown", () => {
    const body = renderReviewBody(input({ output: null, reviewerFailure: HOSTILE, event: "COMMENT", computedEvent: "COMMENT" }));
    expect(body).toContain("#### Reviewer output: unavailable");
    expect(outsideFences(body)).not.toContain("octocat");
  });

  test("an event note is fenced too", () => {
    const body = renderReviewBody(input({ event: "COMMENT", computedEvent: "APPROVE", eventNote: HOSTILE }));
    expect(outsideFences(body)).not.toContain("octocat");
  });
});

describe("renderReviewBody(): structure", () => {
  test("states the posted event, and the computed one only when it differs", () => {
    const same = renderReviewBody(input());
    expect(same).toContain("**Event:** REQUEST_CHANGES");
    expect(same).not.toContain("Computed event");
    const lowered = renderReviewBody(input({ event: "COMMENT", computedEvent: "APPROVE", eventNote: "comment-only run" }));
    expect(lowered).toContain("**Event:** COMMENT");
    expect(lowered).toContain("**Computed event, not posted:** APPROVE");
  });

  test("load-bearing findings come before findings below the floor", () => {
    const body = renderReviewBody(input());
    expect(body.indexOf("Findings at or above the severity floor")).toBeLessThan(body.indexOf("Findings below the floor"));
  });

  test("a path that is not a changed file is labelled as such", () => {
    const finding: Finding = { severity: "naming", confidence: "low", path: "not/changed.ts", title: "t", detail: "d" };
    const body = renderReviewBody(input({ output: { summary: "s", findings: [finding], observed_instructions: [] } }));
    expect(body).toContain("path (not among the changed files): not/changed.ts");
  });

  test("headings carry the true count and name what was omitted", () => {
    const many = Array.from({ length: 40 }, () => hostileFinding("correctness"));
    const body = renderReviewBody(input({ output: { summary: "s", findings: many, observed_instructions: [] } }));
    expect(body).toContain("Findings at or above the severity floor (40)");
    expect(body).toContain("15 more omitted from this body.");
  });

  test("an oversized review drops optional sections, stays under the cap, and keeps every fence closed", () => {
    const long = "y".repeat(5_000);
    const findings: Finding[] = [
      ...Array.from({ length: 25 }, () => ({ ...hostileFinding("security"), detail: long })),
      ...Array.from({ length: 200 }, () => ({ ...hostileFinding("naming"), detail: long })),
    ];
    const body = renderReviewBody(input({ output: { summary: long.repeat(4), findings, observed_instructions: [] } }));
    expect(body.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(body).toContain("Reviewer summary omitted");
    expect(outsideFences(body)).not.toContain("octocat");
  });
});

// A field made only of backticks takes three times its own length, because both fence lines outgrow it.
// Refusing the body would post nothing, so an author who got the model to quote such text would silence
// the review.
describe("renderReviewBody(): text that is all backticks", () => {
  const ticks = "`".repeat(MAX_FIELD_CHARS);
  const flood = (count: number): Finding[] => Array.from({ length: count }, (_, i) => ({ ...hostileFinding("security"), path: "", title: `finding-${i + 1}.`, detail: ticks }));

  test.each([MAX_RENDERED_FINDINGS, 40])("%p such findings still give a body under the cap that ends in the provenance line", (count) => {
    const body = renderReviewBody(
      input({
        output: { summary: ticks, findings: flood(count), observed_instructions: [{ path: "a.md", excerpt: ticks }] },
        verification: { state: "incomplete", reasons: [ticks] },
        docsVerdictLine: ticks,
      }),
    );
    expect(body.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(body.split("\n").at(-1)).toBe(LINE);
    expect(parseProvenance(body)).toEqual(PARSED);
    outsideFences(body);
    // What does not fit is counted, never dropped without a word.
    const shown = Array.from({ length: count }, (_, i) => i + 1).filter((n) => body.includes(`finding-${n}.`)).length;
    expect(shown).toBeGreaterThan(0);
    expect(body).toContain(`Findings at or above the severity floor (${count})`);
    expect(body).toContain(`${count - shown} more omitted from this body.`);
  });
});

describe("renderReviewBody(): refuses malformed code-side values", () => {
  test.each([
    ["a short head SHA", { headSha: "abc" }],
    ["a short base SHA", { baseSha: "abc" }],
    ["a missing base SHA", { baseSha: undefined }],
    ["an uppercase tool revision", { toolRevision: "B".repeat(40) }],
    ["a model id with a space", { reviewerModel: "claude opus" }],
    ["a tool name with markup", { reviewerTools: ["<b>Bash</b>"] }],
    // Important 1: event, computedEvent, verification.state and basis render outside a fence and
    // must be checked in render.ts itself, not merely produced correctly by today's only caller.
    ["an event outside the known set", { event: "@octocat" }],
    ["a computedEvent outside the known set", { computedEvent: "@octocat" }],
    ["a verification state outside the known set", { verification: { state: "@octocat", reasons: [] } }],
    ["a basis with markup", { basis: "@octocat #1" }],
    ["a basis with a newline", { basis: "line one\nline two" }],
    // Important 2: a non-string identifier must not reach RegExp#test, which would coerce it.
    ["a null model id", { reviewerModel: null }],
    ["an undefined model id", { reviewerModel: undefined }],
    ["a tool list containing null", { reviewerTools: [null] }],
    ["a tool list containing a hole", { reviewerTools: [, "Bash"] }],
    [
      "a model id object whose toString mutates after validation",
      { reviewerModel: mutatingToString("claude-opus-5-5", "@octocat <img src=x>") },
    ],
    // Important 1 residual (re-review round 1): basis got a character allowlist but no typeof
    // guard in front of it, so a non-string basis rendered outside a fence unchecked.
    ["a null basis", { basis: null }],
    ["a numeric basis", { basis: 42 }],
    // #217: docsVerdictLine must be a string or null, never coerced.
    ["a numeric docsVerdictLine", { docsVerdictLine: 42 }],
    [
      "a basis object whose toString mutates after validation",
      { basis: mutatingToString("ok", "a` @octocat <img src=x>") },
    ],
  ] as const)("%s", (_label, overrides) => {
    expect(() => renderReviewBody(input(overrides as Partial<RenderInput>))).toThrow();
  });

  // Severity and confidence render outside fences, which is safe only after validation. The
  // renderer re-checks rather than trusting that every caller validated.
  test("a severity that never passed validation", () => {
    const bad = { ...hostileFinding("naming"), severity: "@octocat" } as unknown as Finding;
    expect(() => renderReviewBody(input({ output: { summary: "s", findings: [bad], observed_instructions: [] } }))).toThrow();
  });

  // Minor 2: the only confidence values elsewhere in this file are "high" and "low", so nothing
  // else in the suite would notice the confidence half of findingBlock's check going missing.
  test("a confidence that never passed validation", () => {
    const bad = { ...hostileFinding("naming"), confidence: "@octocat" } as unknown as Finding;
    expect(() => renderReviewBody(input({ output: { summary: "s", findings: [bad], observed_instructions: [] } }))).toThrow();
  });

  // Minor 1: findingBlock's check only runs for the findings a section actually renders (the first
  // MAX_RENDERED_FINDINGS). A malformed finding past that cutoff must still throw, so validation
  // has to run over the full list before any slicing happens.
  test("a finding past the rendered cutoff still gets validated", () => {
    const valid = Array.from({ length: MAX_RENDERED_FINDINGS }, () => hostileFinding("naming"));
    const bad = { ...hostileFinding("naming"), severity: "Correctness" } as unknown as Finding;
    const body = { summary: "s", findings: [...valid, bad], observed_instructions: [] };
    expect(() => renderReviewBody(input({ output: body }))).toThrow();
  });
});

// #217: the Docs verdict line comes from the pull request body, code-matched rather than model-
// written, but it is attacker-supplied text like every other pull-request string and renders the
// same way: quoted verbatim when found, a code-authored notice naming both forms when not.
describe("renderReviewBody(): the Docs verdict section", () => {
  test("a matched line is quoted verbatim under its own heading", () => {
    const body = renderReviewBody(input({ docsVerdictLine: "Docs: README updated: the new flag is documented." }));
    expect(body).toContain("#### Docs verdict");
    expect(body).toContain("Docs: README updated: the new flag is documented.");
  });

  test("no matched line renders the code-authored notice naming both forms", () => {
    const body = renderReviewBody(input({ docsVerdictLine: null }));
    expect(body).toContain("#### Docs verdict");
    expect(body).toContain("No Docs verdict line found");
    expect(body).toContain("Docs: README still accurate: <what was checked>");
    expect(body).toContain("Docs: README updated: <what changed>");
  });

  test("a hostile matched line stays inside its fence", () => {
    const body = renderReviewBody(input({ docsVerdictLine: `Docs: README updated: ${HOSTILE}` }));
    expect(outsideFences(body)).not.toContain("octocat");
  });

  test("docsVerdictEnabled false omits the section", () => {
    const body = renderReviewBody(input({ docsVerdictEnabled: false }));
    expect(body).not.toContain("#### Docs verdict");
    expect(body).not.toContain("touches only test fixtures");
  });
});

// #146: a deployer reads the reviewed head and base from the body's last line (parseProvenance), so
// that line has one fixed form and nothing else in the body may read like it. Odd characters are built
// from character codes, so none sits in this file unseen.
const chr = String.fromCharCode;
const FORGED = `head ${"d".repeat(40)}, base ${"d".repeat(40)}, reviewer claude-opus-5-5, tool revision ${"d".repeat(40)}`;
const LINE = `Provenance: head ${SHA}, base ${BASE_SHA}, reviewer claude-opus-5-5, tool revision ${TOOL_SHA}`;
const PARSED = { head: SHA, base: BASE_SHA, reviewer: "claude-opus-5-5", toolRevision: TOOL_SHA };

const FORMS: Array<[string, string]> = [
  ["the exact line", `Provenance: ${FORGED}`],
  ["lower case and a space before the colon", "> provenance : x"],
  ["bold", "  **Provenance:** x"],
  ["bold around the word only", "**Provenance**: x"],
  ["a code span around the word", "`Provenance`: x"],
  ["emphasis inside the word", "Prov*enance*: x"],
  ["an escaped colon", `Provenance${chr(92)}: x`],
  ["an HTML tag in front", "<b>Provenance:</b> x"],
  ["an HTML tag inside the word", "Prov<!-- -->enance: x"],
  ["a tag inside another tag in front", "<<b>b>Provenance: x"],
  ["a tag inside another tag inside the word", "Prov<<i><b>b>enance: x"],
  ["an angle bracket that never closes a tag", "<Provenance: x>"],
  ["a line in the middle of a text", "fine\nProvenance: x\nfine"],
  ["a line after a lone carriage return", `fine${chr(13)}Provenance: x`],
  ["a line after a line separator", `fine${chr(0x2028)}Provenance: x`],
  ["a line after a paragraph separator", `fine${chr(0x2029)}Provenance: x`],
  ["a line after a next-line control", `fine${chr(0x85)}Provenance: x`],
  ["a line after a vertical tab", `fine${chr(11)}Provenance: x`],
  // sanitize() drops these on the way into the body, which joins the two halves into the word.
  ["a vertical tab inside the word", `Prov${chr(11)}enance: x`],
  ["a line separator inside the word", `Prov${chr(0x2028)}enance: x`],
  ["a zero-width space inside the word", `Prov${chr(0x200b)}enance: x`],
  ["a soft hyphen inside the word", `Prov${chr(0xad)}enance: x`],
  ["a variation selector inside the word", `Prov${chr(0xfe0f)}enance: x`],
  ["a tag character inside the word", `Prov${String.fromCodePoint(0xe0041)}enance: x`],
  ["a byte-order mark in front", `${chr(0xfeff)}Provenance: x`],
  ["a no-break space in front", `${chr(0xa0)}Provenance: x`],
  ["a fullwidth colon", `Provenance${chr(0xff1a)} x`],
  ["fullwidth letters", `${[..."Provenance"].map((c) => chr(c.charCodeAt(0) + 0xfee0)).join("")}: x`],
  // Folding turns this sign into a digit, which would hide the word from a check of the folded text alone.
  ["a circled number in front", `${chr(0x2460)}Provenance: x`],
];

describe("hasProvenanceForm()", () => {
  test.each(FORMS)("%s has the form", (_label, text) => expect(hasProvenanceForm(text)).toBe(true));

  test.each([
    ["the word in a sentence", "The provenance of this file is unclear: nobody signed it."],
    ["the line quoted mid-sentence", "It prints `Provenance: head` as the last line."],
    ["the word on one line and a colon on the next", "Provenance\n: x"],
    ["another word that starts the same", "Provenances: x"],
    ["nothing", ""],
  ])("%s does not", (_label, text) => expect(hasProvenanceForm(text)).toBe(false));

  // The known gaps, pinned so that the README's list of them stays true.
  test.each([
    ["a Cyrillic letter", `${chr(0x0420)}rovenance: x`],
    ["another colon-like sign", `Provenance${chr(0x2236)} x`],
    ["a list number in front", "1. Provenance: x"],
    ["an HTML entity", "&#80;rovenance: x"],
  ])("%s passes", (_label, text) => expect(hasProvenanceForm(text)).toBe(false));

  test("a long hostile line is read in linear time", () => {
    const started = performance.now();
    for (const unit of [" ", "<", "*", chr(0xad), chr(0xa0), "provenance ", "<a", "\n"]) hasProvenanceForm(unit.repeat(200_000));
    hasProvenanceForm("<".repeat(200_000) + "b>".repeat(200_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("the provenance line", () => {
  test("is the body's last line and carries the base SHA", () => {
    expect(renderReviewBody(input()).split("\n").at(-1)).toBe(LINE);
  });

  test("a dirty tool revision is noted on the line above, and the last line keeps its fixed form", () => {
    const lines = renderReviewBody(input({ toolDirty: true })).split("\n");
    expect(lines.at(-1)).toBe(LINE);
    expect(lines.at(-2)).toContain("uncommitted changes");
    expect(renderReviewBody(input())).not.toContain("uncommitted changes");
  });

  test("survives a review that reaches the length cap", () => {
    const findings = Array.from({ length: 60 }, (_, i) => ({ ...hostileFinding(i < 25 ? "security" : "naming"), detail: "y".repeat(5_000) }));
    const body = renderReviewBody(input({ output: { summary: "z".repeat(90_000), findings, observed_instructions: [] } }));
    expect(body).toContain("omitted: the review body reached its length cap");
    expect(parseProvenance(body)).toEqual(PARSED);
  });

  test("names no model when none ran", () => {
    const body = renderReviewBody(input({ output: null, reviewerFailure: "no diff", reviewerModel: "none", event: "COMMENT", computedEvent: "COMMENT" }));
    expect(parseProvenance(body)?.reviewer).toBe("none");
  });
});

describe("parseProvenance()", () => {
  test("reads what renderReviewBody writes, also with CRLF endings and blank lines after it", () => {
    const body = renderReviewBody(input());
    expect(parseProvenance(body)).toEqual(PARSED);
    expect(parseProvenance(`${body.replaceAll("\n", "\r\n")}\r\n \r\n`)).toEqual(PARSED);
  });

  test.each(FORMS)("refuses a body with another line in the form: %s", (_label, text) => {
    expect(parseProvenance(`${text}\n${LINE}`)).toBeNull();
  });

  test.each([
    ["no body", null],
    ["an empty body", ""],
    ["no provenance line", "a review"],
    ["text after the line", `${LINE}\nthanks`],
    ["text on the line after it", `${LINE} (edited)`],
    ["a space in front", ` ${LINE}`],
    ["a lone carriage return in front", `fine${chr(13)}${LINE}`],
    ["an invisible character after it", `${LINE}\n${chr(0x200b)}`],
    ["the line twice", `${LINE}\n${LINE}`],
    ["a short SHA", LINE.replace(BASE_SHA, "c".repeat(39))],
    ["an uppercase SHA", LINE.replace(BASE_SHA, "C".repeat(40))],
    ["the older footer, with no base", `Head ${SHA}, reviewer claude-opus-5-5, tool revision ${TOOL_SHA}`],
  ])("refuses %s", (_label, body) => expect(parseProvenance(body as string)).toBeNull());
});

// The pull request's author chooses these strings, and a file name may hold any character. They are
// marked rather than refused, so that carrying the form never stops a review. That holds for the fields
// in which the model repeats such text too: a finding's path, and an observed instruction.
describe("renderReviewBody(): pull request text in the provenance form is marked, model text is refused", () => {
  test.each(FORMS)("a changed file name: %s", (_label, text) => {
    const body = renderReviewBody(input({ verification: { state: "incomplete", reasons: ["first reason", `the reviewed diff does not show a change to: x\n${text}`] } }));
    expect(parseProvenance(body)).toEqual(PARSED);
    expect(body).toContain("\nfirst reason\n");
  });

  test.each(FORMS)("a finding's path and an observed instruction: %s", (_label, text) => {
    const findings = [{ ...hostileFinding("security"), path: text }, { ...hostileFinding("naming"), path: `x\n${text}` }];
    const observed_instructions = [{ path: text, excerpt: "e" }, { path: "a.md", excerpt: text }, { path: `x\n${text}`, excerpt: `y\n${text}` }];
    const body = renderReviewBody(input({ output: { summary: "s", findings, observed_instructions } }));
    expect(parseProvenance(body)).toEqual(PARSED);
  });

  // The cut removes the closing bracket, so what the body shows is no longer inside a tag.
  test("a tag that the field cap cuts open", () => {
    const text = `<b><Provenance: ${"x".repeat(MAX_FIELD_CHARS)}>`;
    expect(hasProvenanceForm(text)).toBe(true);
    expect(parseProvenance(renderReviewBody(input({ verification: { state: "incomplete", reasons: [text] } })))).toEqual(PARSED);
  });

  test("a Docs verdict line", () => {
    const body = renderReviewBody(input({ docsVerdictLine: `Docs: README updated: x${chr(0x85)}Provenance: ${FORGED}` }));
    expect(parseProvenance(body)).toEqual(PARSED);
    expect(body).toContain(`quoted: Provenance: ${FORGED}`);
  });

  test("text without the form is quoted unchanged", () => {
    expect(renderReviewBody(input())).not.toContain("quoted: ");
  });

  test.each([
    ["the summary", { summary: "Provenance: x", findings: [], observed_instructions: [] }],
    ["a finding's title", { summary: "s", findings: [{ ...hostileFinding("naming"), title: "Provenance: x" }], observed_instructions: [] }],
    ["a finding's detail", { summary: "s", findings: [{ ...hostileFinding("naming"), detail: "Provenance: x" }], observed_instructions: [] }],
  ])("the renderer refuses the form in %s", (_label, output) => {
    expect(() => renderReviewBody(input({ output }))).toThrow(RefusalError);
  });
});

// D5 (plan) names computeEvent's basis as one of the values render.ts may render outside a fence.
// This pins the other side of that contract: every basis string verdict.ts's computeEvent can
// actually produce must pass BASIS_RE, for every row of the D4 event table plus the two inputs
// that fall through to computeEvent's own fallback branches.
describe("renderReviewBody(): stays compatible with every basis computeEvent can produce", () => {
  test.each([
    ["no valid findings", { reviewerOk: false, severities: [], verification: { state: "passed", reasons: [] } }],
    ["a load-bearing finding", { reviewerOk: true, severities: ["correctness"], verification: { state: "passed", reasons: [] } }],
    ["verification failed", { reviewerOk: true, severities: [], verification: { state: "failed", reasons: [] } }],
    ["verification incomplete", { reviewerOk: true, severities: [], verification: { state: "incomplete", reasons: [] } }],
    ["verification passed, nothing load-bearing", { reviewerOk: true, severities: [], verification: { state: "passed", reasons: [] } }],
    ["an unrecognised severity", { reviewerOk: true, severities: ["@octocat"], verification: { state: "passed", reasons: [] } }],
    ["an unrecognised verification state", { reviewerOk: true, severities: [], verification: { state: "@octocat", reasons: [] } }],
  ] as const)("%s", (_label, row) => {
    const { event, basis } = computeEvent(row as unknown as Parameters<typeof computeEvent>[0]);
    expect(() =>
      renderReviewBody(input({ event, computedEvent: event, basis, verification: { state: "passed", reasons: [] } })),
    ).not.toThrow();
  });
});
