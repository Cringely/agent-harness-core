// Helpers both PR sources share, so a local review and a GitHub review assemble the same snapshot
// from the same inputs.

import { MAX_HEAD_FILE_BYTES, MAX_HEAD_FILES_TOTAL_BYTES, MAX_LINKED_ISSUES, RefusalError, type FileText, type PrSnapshot, type RepoPolicy } from "./types";

// GitHub's closing keywords: close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved,
// optionally followed by a colon. "Refs #n" is deliberately not a link: it names context, not the
// requirement the change claims to meet.
export function linkedIssueNumbers(body: string): number[] {
  const found: number[] = [];
  for (const match of body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d{1,7})\b/gi)) {
    const number = Number(match[1]);
    if (number > 0 && !found.includes(number)) found.push(number);
    if (found.length === MAX_LINKED_ISSUES) break;
  }
  return found;
}

// The policy's project standards and living documents, through `readAtBase`, which answers null for a
// path absent at the base commit. A missing or blank standard refuses, because the review would be
// held to less than the operator configured. A missing or blank living document is listed instead.
export async function readPolicyDocs(
  policy: RepoPolicy,
  readAtBase: (path: string) => Promise<string | null> | string | null,
): Promise<Pick<PrSnapshot, "projectStandards" | "livingDocs" | "missingLivingDocs">> {
  const projectStandards: FileText[] = [];
  for (const path of policy.projectStandards) {
    const content = await readAtBase(path);
    if (content === null || content.trim() === "") {
      throw new RefusalError("a configured project standards file is missing or empty at the base commit; nothing was posted", "project-standards");
    }
    projectStandards.push({ path, content });
  }
  const livingDocs: FileText[] = [];
  const missingLivingDocs: string[] = [];
  for (const path of policy.livingDocs) {
    const content = await readAtBase(path);
    if (content === null || content.trim() === "") missingLivingDocs.push(path);
    else livingDocs.push({ path, content });
  }
  return { projectStandards, livingDocs, missingLivingDocs };
}

// One read per path however often it is asked for, since each read from GitHub is a request. Give it
// a reader for one fixed commit only.
export function shareReads(read: (path: string) => Promise<string | null>): (path: string) => Promise<string | null> {
  const reads = new Map<string, Promise<string | null>>();
  return (path) => {
    const earlier = reads.get(path);
    if (earlier !== undefined) return earlier;
    const first = read(path);
    reads.set(path, first);
    return first;
  };
}

export function selectHeadFiles(candidates: readonly FileText[]): { headFiles: FileText[]; omittedFiles: string[] } {
  const headFiles: FileText[] = [];
  const omittedFiles: string[] = [];
  let total = 0;
  for (const file of candidates) {
    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes > MAX_HEAD_FILE_BYTES || file.content.includes("\u0000") || total + bytes > MAX_HEAD_FILES_TOTAL_BYTES) {
      omittedFiles.push(file.path);
      continue;
    }
    headFiles.push(file);
    total += bytes;
  }
  return { headFiles, omittedFiles };
}
