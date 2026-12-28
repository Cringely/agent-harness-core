// A PrSource over two commits in a local repository, with no GitHub access. It exists for the
// offline acceptance runs in tools/pr-review/acceptance/offline.ts, where the diff under review is
// a historical one (round one of #98) or a fixture built on top of it, neither of which can be
// opened as a pull request against master today.
//
// CI's result is not something a local repository knows, so the caller states it with `checks`,
// and syntheticCheckRuns() turns that statement into check runs with the policy's required names.
// The policy (#318) also names the workflow and the documents read at the base commit.

import { collectSidePinProblems } from "./ci-pins";
import { uncoveredDiffPaths, type ListedFile } from "./diff-coverage";
import { extraWorkflowPaths, policyPathsProblem } from "./repo-policy";
import { readPolicyDocs, selectHeadFiles } from "./snapshot";
import type { CheckRun, FileText, IssueText, PrSnapshot, PrSource, RepoPolicy, RequiredCheck } from "./types";

export type SyntheticChecks = "passed" | "failed" | "incomplete";

export function syntheticCheckRuns(state: SyntheticChecks, checks: readonly RequiredCheck[]): CheckRun[] {
  return checks.map((check, i) => {
    if (i === 0 && state === "failed") return { name: check.name, appSlug: check.appSlug, status: "completed", conclusion: "failure" };
    if (i === 0 && state === "incomplete") return { name: check.name, appSlug: check.appSlug, status: "in_progress", conclusion: null };
    return { name: check.name, appSlug: check.appSlug, status: "completed", conclusion: "success" };
  });
}

export interface LocalSourceOptions {
  repoDir: string;
  base: string;
  head: string;
  checks: SyntheticChecks;
  policy: RepoPolicy;
  harnessStandards: readonly FileText[];
  issues?: IssueText[];
  title?: string;
  body?: string;
}

function git(repoDir: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed with exit code ${proc.exitCode}: ${proc.stderr.toString().trim().slice(0, 300)}`);
  }
  return proc.stdout.toString();
}

function gitOrNull(repoDir: string, args: string[]): string | null {
  const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" });
  return proc.exitCode === 0 ? proc.stdout.toString() : null;
}

// For the diff and for the listing it is checked against. The prefixes, the submodule format and the
// space on a blank context line are what diff-coverage.ts reads. The operator's git config can change
// all of them, and can replace a file's content with a text conversion or report a copy, which the
// listing would write like a rename.
const DIFF = ["-c", "diff.suppressBlankEmpty=false", "diff"];
const FORMAT = ["--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"];

// The files git lists as changed, both names of a rename included. A binary file has no counts there
// and gets 0 and 0, as in GitHub's listing.
function numstat(repoDir: string, from: string, to: string): Omit<ListedFile, "removed">[] {
  const fields = git(repoDir, [...DIFF, ...FORMAT, "--numstat", "-z", from, to]).split("\0");
  const files: Omit<ListedFile, "removed">[] = [];
  // The last field is the empty one after the last NUL.
  for (let i = 0; i < fields.length - 1; i++) {
    const [added, deleted, ...rest] = fields[i]!.split("\t");
    const name = rest.join("\t");
    // A rename leaves the name empty, and the previous and the new name follow as fields of their own.
    const names = name === "" ? [fields[i + 2]!, fields[i + 1]!] : [name];
    if (name === "") i += 2;
    files.push({ names, added: added === "-" ? 0 : Number(added), deleted: deleted === "-" ? 0 : Number(deleted) });
  }
  return files;
}

function changedFileListing(repoDir: string, baseSha: string, headSha: string): ListedFile[] {
  const withStatus = (status: string) =>
    git(repoDir, [...DIFF, ...FORMAT, "--name-only", "-z", `--diff-filter=${status}`, baseSha, headSha]).split("\0").filter(Boolean);
  const removed = withStatus("D");
  const listing = numstat(repoDir, baseSha, headSha).map((file) => ({ ...file, removed: removed.includes(file.names[0]!) }));
  const typeChanged = withStatus("T");
  if (typeChanged.length === 0) return listing;
  // For a type change the diff deletes the old file and creates the new one, where the listing compares
  // the two and leaves out a line they share. So its counts are taken against a tree with no files. Whole
  // trees, because git on Windows reads a backslash in a path argument as a slash.
  const noFiles = git(repoDir, ["hash-object", "-t", "tree", "--stdin"]).trim();
  const deletions = numstat(repoDir, baseSha, noFiles);
  const creations = numstat(repoDir, noFiles, headSha);
  return listing.map((file) => {
    const name = file.names[0]!;
    if (!typeChanged.includes(name)) return file;
    const inTree = (files: Omit<ListedFile, "removed">[]) => files.find(({ names }) => names[0] === name);
    return { ...file, added: inTree(creations)?.added, deleted: inTree(deletions)?.deleted };
  });
}

export class LocalGitSource implements PrSource {
  constructor(private readonly options: LocalSourceOptions) {
    const problem = policyPathsProblem(options.policy);
    if (problem !== null) throw new Error(`in the policy, ${problem}`);
  }

  async snapshot(): Promise<PrSnapshot> {
    const { repoDir } = this.options;
    const baseSha = git(repoDir, ["rev-parse", "--verify", `${this.options.base}^{commit}`]).trim();
    const headSha = git(repoDir, ["rev-parse", "--verify", `${this.options.head}^{commit}`]).trim();

    const diff = git(repoDir, [...DIFF, ...FORMAT, baseSha, headSha]);
    const listing = changedFileListing(repoDir, baseSha, headSha);
    // Both names of a rename, which is what the coverage rules in verdict.ts need.
    const changedFiles = listing.flatMap((file) => file.names);
    const commitMessages = git(repoDir, ["log", "--reverse", "--format=%B%x00", `${baseSha}..${headSha}`])
      .split("\0")
      .map((message) => message.trim())
      .filter(Boolean);

    const candidates: FileText[] = [];
    for (const path of changedFiles) {
      const content = gitOrNull(repoDir, ["show", `${headSha}:${path}`]);
      if (content !== null) candidates.push({ path, content });
    }
    const { headFiles, omittedFiles } = selectHeadFiles(candidates);

    const readAtBase = (path: string) => gitOrNull(repoDir, ["show", `${baseSha}:${path}`]);
    const policyDocs = await readPolicyDocs(this.options.policy, readAtBase);

    const extraWorkflowTexts: Record<string, string | null> = {};
    for (const path of extraWorkflowPaths(this.options.policy)) extraWorkflowTexts[path] = readAtBase(path);
    const ciPinProblems = await collectSidePinProblems(this.options.policy, {
      base: async (path) => readAtBase(path),
      head: async (path) => gitOrNull(repoDir, ["show", `${headSha}:${path}`]),
    });

    return {
      repo: "local",
      number: null,
      title: this.options.title ?? "(local review)",
      body: this.options.body ?? "",
      baseSha,
      headSha,
      isOpen: true,
      diff,
      changedFiles,
      // git diff --numstat lists every changed path; there is no ceiling to fall short of.
      changedFilesComplete: true,
      uncoveredDiffPaths: uncoveredDiffPaths(diff, listing),
      commitMessages,
      headFiles,
      omittedFiles,
      linkedIssues: this.options.issues ?? [],
      harnessStandards: [...this.options.harnessStandards],
      ...policyDocs,
      // There is no GitHub repository behind this source, so the revisions the caller named stand in
      // for the branches, and nothing here is public: a snapshot from this source is never posted.
      repoId: 0,
      isPublic: false,
      headRef: this.options.head,
      defaultBranch: this.options.base,
      workflowText: readAtBase(this.options.policy.ciWorkflowPath),
      extraWorkflowTexts,
      ciPinProblems,
      checkRuns: syntheticCheckRuns(this.options.checks, this.options.policy.requiredChecks),
    };
  }
}
