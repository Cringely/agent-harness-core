// The hub config the pr-review and publish tests share: tools/pr-review/hub-config.example.json, whose one entry is
// this repository's. test/pr-review-hub-config.test.ts pins that entry against
// .github/workflows/test.yml. Not a test file.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseHubConfig } from "../tools/pr-review/hub-config";
import type { RepoPolicy } from "../tools/pr-review/types";

export const EXAMPLE_PATH = join(import.meta.dir, "..", "tools", "pr-review", "hub-config.example.json");

// The example file's raw JSON, a fresh copy per call so a test may mutate it.
export const exampleConfig = (): any => JSON.parse(readFileSync(EXAMPLE_PATH, "utf8"));

// The example file's JSON with its entries replaced.
export const configWith = (repos: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ ...exampleConfig(), repos, ...extra });

// A complete, valid entry for a placeholder repository.
export const entry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  repo: "owner/example",
  app: "reviewer",
  mode: "post",
  mergeGuard: "off",
  ciWorkflowPath: ".github/workflows/ci.yml",
  requiredChecks: [{ name: "build", appSlug: "github-actions" }],
  powershellSuiteCoverage: false,
  cannotVouchAdd: [],
  livingDocs: [],
  projectStandards: ["CONTRIBUTING.md"],
  docsVerdictLine: false,
  maxDiffBytes: 600000,
  dailyModelRuns: 20,
  ...overrides,
});

function examplePolicy(): RepoPolicy {
  const parsed = parseHubConfig(readFileSync(EXAMPLE_PATH, "utf8"));
  if (!parsed.ok) throw new Error(`the example hub config does not parse: ${parsed.reason}`);
  return parsed.config.repos[0]!;
}

// This repository's policy, as the example file configures it.
export const EXAMPLE_POLICY: RepoPolicy = examplePolicy();
