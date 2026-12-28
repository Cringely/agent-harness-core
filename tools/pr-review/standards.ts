// The harness standards every review is held to, whatever repository it is in (#146). They are read
// from the reviewer's own checkout, so a pull request cannot change the copy it is reviewed against. For
// this repository that checkout is a clone of the same one, and a merged change reaches later reviews. A
// posting run refuses an unclean checkout (pipeline.ts), so a posted review was held to committed text.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./tool-state";
import type { FileText } from "./types";

// `.claude/guardrails.md` is gitignored in this repository, so the template it is installed from
// stands in for it. A repository's own standards, CONTRIBUTING.md here, are its hub config entry's
// projectStandards instead.
export const HARNESS_STANDARDS_PATHS = [
  "core/claude/templates/guardrails.template.md",
  "core/claude/rules/fix-quality.md",
  "account/claude/rules/bounded-review.md",
  "account/claude/rules/security.md",
] as const;

// Throws when any file is missing or blank: a shorter standard would lower the bar with no signal.
// The message leaves out `root`, whose path can hold the workstation username. `root` is a test seam.
export function loadHarnessStandards(root: string = REPO_ROOT): FileText[] {
  return HARNESS_STANDARDS_PATHS.map((path) => {
    let content: string;
    try {
      content = readFileSync(join(root, path), "utf8");
    } catch {
      throw new Error(`the harness standards file ${path} cannot be read from the reviewer's checkout`);
    }
    if (content.trim() === "") throw new Error(`the harness standards file ${path} is empty in the reviewer's checkout`);
    return { path, content };
  });
}
