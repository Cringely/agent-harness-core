// The scan a review of a public repository passes before it is posted (#146): the operator's personal
// terms, and commit ids that must not be named in public. A private repository is checked for the
// declared identity alone (identity.ts).
//
// A hit is reported by class and number, and a reason never quotes the list, so neither can publish
// what the list protects.

import { hasRepeatedKey } from "./hub-config";
import { canon } from "./identity";
import { RefusalError } from "./types";

export interface PublicScan {
  terms: string[];
  staleIds: string[];
}

const STALE_ID_RE = /^[0-9a-f]{7,40}$/;
// The shortest id parsePublicScan takes.
const SHORT_ID_LENGTH = 7;

// The form both sides are compared in. The second normalization joins a letter and its accent when the
// character canon removed sat between them. Capitals last, because lowercasing alone leaves a sharp s
// apart from SS and a final sigma apart from the other one.
function fold(text: string): string {
  return canon(text).normalize("NFKC").toLowerCase().toUpperCase();
}

// An entry that folds to nothing is found nowhere. A plain substring test would find it everywhere.
function holds(folded: string, entry: string): boolean {
  const needle = fold(entry).trim();
  return needle !== "" && folded.includes(needle);
}

// Both keys are required and no other is allowed, so a misspelled or forgotten one cannot leave half
// the scan out unnoticed. A reason reads after the caller's own noun ("the public scan is not ...").
export function parsePublicScan(raw: string): { ok: true; value: PublicScan } | { ok: false; reason: string } {
  let parsed: unknown;
  let repeatsKey: boolean;
  try {
    parsed = JSON.parse(raw);
    // In here because it walks the parsed value, and nesting deep enough overflows the stack.
    repeatsKey = hasRepeatedKey(raw, parsed);
  } catch {
    return { ok: false, reason: "is not valid JSON, or nests too deeply to check" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, reason: "is not a JSON object" };
  if (Object.keys(parsed).sort().join() !== "staleIds,terms") return { ok: false, reason: "must hold the keys terms and staleIds and no other" };
  if (repeatsKey) return { ok: false, reason: "repeats a key" };
  const { terms, staleIds } = parsed as Record<string, unknown>;
  if (!Array.isArray(terms) || terms.length === 0) return { ok: false, reason: "must hold terms as a list with at least one entry" };
  const badTerm = terms.findIndex((term) => typeof term !== "string" || !holds(fold(term), term));
  if (badTerm !== -1) return { ok: false, reason: `has a term, #${badTerm + 1}, that is not text or is blank once invisible characters are removed` };
  if (!Array.isArray(staleIds) || !staleIds.every((id) => typeof id === "string" && STALE_ID_RE.test(id))) {
    return { ok: false, reason: "must hold staleIds as a list of commit ids, each 7 to 40 lowercase hex characters" };
  }
  return { ok: true, value: { terms, staleIds } };
}

// A term is found inside a longer word too. A commit id is looked for by its first characters, because
// a text may write it at any length from there up. Throws rather than report "clean" when the scan holds
// nothing, or an entry it could not find even in the entry itself.
export function findPublicScanHits(text: string, scan: PublicScan): string[] {
  const entries = [
    ...scan.terms.map((entry, i) => ({ label: `personal term #${i + 1}`, entry })),
    ...scan.staleIds.map((entry, i) => ({ label: `stale commit id #${i + 1}`, entry: entry.slice(0, SHORT_ID_LENGTH) })),
  ];
  if (entries.length === 0) throw new RefusalError("the public-repository scan holds nothing to look for");
  const folded = fold(text);
  return entries.flatMap(({ label, entry }) => {
    if (!holds(fold(entry), entry)) throw new RefusalError(`the public-repository scan cannot look for ${label}, which is blank`);
    return holds(folded, entry) ? [label] : [];
  });
}
