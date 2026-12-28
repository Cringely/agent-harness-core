// The hub config (#146): one operator-held JSON file that says, for every repository this reviewer
// serves, which checks and which CI workflow verify a pull request, and how a review may post. It
// is the only source of that policy. No repository, this one included, has a policy built in, and
// one the file does not list gets no review: the CLI refuses before the App key is read.
// hub-config.example.json is a complete file with placeholder references.
//
// Every key is required at every level except a check's workflowPath, and any other key refuses. An
// invalid file refuses as a whole, whatever repository was asked for, so nothing ever runs on the
// valid part of a file its operator got wrong.
//
// Refusal reasons name a key path and a rule, never a value from the file, a key the operator wrote,
// the file's own path, or another repository in it: the reason reaches stdout under --json, and the
// path carries the workstation username. The file holds references to secrets, never a secret.

import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { checkOutsideCheckout, type PolicyFsOps } from "./outside-checkout";
import { ACTIONS_APP_SLUG, appSlugProblem, checkNameProblem, hasUnsafeChar, repoPathProblem, workflowPathProblem } from "./repo-policy";
import {
  CODE_SCANNING_APP_SLUG,
  MAX_DIFF_BYTES,
  RefusalError,
  SHA_RE,
  parseRepo,
  type AppConfig,
  type HubConfig,
  type RepoPolicy,
  type RequiredCheck,
} from "./types";

export const MAX_HUB_CONFIG_BYTES = 65536;
export const OP_REF_RE = /^op:\/\/[^\s/]+\/[^\s/]+\/[^\s]+$/;
const APP_NAME_RE = /^[a-z0-9-]{1,40}$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export type HubConfigLoad = { ok: true; config: HubConfig } | { ok: false; reason: string };

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// The value as an object holding exactly these keys, bar the optional ones. A key this version
// cannot honor refuses, because silently dropping one would review a repository against less than
// its operator configured. The refusal names where the key sits, never the key: an operator-authored
// key can be a private name.
function objectAt(value: unknown, at: string, keys: readonly string[], optional: readonly string[] = []): JsonObject {
  if (!isPlainObject(value)) throw new RefusalError(`${at}: must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key) && !optional.includes(key)) {
      throw new RefusalError(`${at}: holds an unsupported key (not supported by this reviewer version)`);
    }
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) throw new RefusalError(`${at}.${key}: is required`);
  }
  return value;
}

function stringAt(value: unknown, at: string, accepts: (text: string) => boolean, rule: string): string {
  if (typeof value !== "string" || !accepts(value)) throw new RefusalError(`${at}: ${rule}`);
  return value;
}

function repoAt(value: unknown, at: string): string {
  return stringAt(value, at, (text) => parseRepo(text) !== null, "must be owner/name");
}

function opRefAt(value: unknown, at: string): string {
  return stringAt(value, at, (text) => OP_REF_RE.test(text) && !hasUnsafeChar(text), "must be an op://vault/item/field reference with no spaces");
}

function booleanAt(value: unknown, at: string): boolean {
  if (typeof value !== "boolean") throw new RefusalError(`${at}: must be true or false`);
  return value;
}

function integerAt(value: unknown, at: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RefusalError(`${at}: must be an integer from ${min} to ${max}`);
  }
  return value;
}

function pathsAt(value: unknown, at: string, options: { dirPrefix: boolean }): string[] {
  if (!Array.isArray(value)) throw new RefusalError(`${at}: must be an array`);
  return value.map((item: unknown, i) => {
    const problem = repoPathProblem(item, options);
    if (problem !== null) throw new RefusalError(`${at}[${i}]: ${problem}`);
    return item as string;
  });
}

function requiredChecksAt(value: unknown, at: string): RequiredCheck[] {
  if (!Array.isArray(value) || value.length === 0) throw new RefusalError(`${at}: must be a non-empty array`);
  const seen = new Set<string>();
  const checks = value.map((raw: unknown, i): RequiredCheck => {
    const checkAt = `${at}[${i}]`;
    const item = objectAt(raw, checkAt, ["name", "appSlug"], ["workflowPath"]);
    const nameProblem = checkNameProblem(item.name);
    if (nameProblem !== null) throw new RefusalError(`${checkAt}.name: ${nameProblem}`);
    const slugProblem = appSlugProblem(item.appSlug);
    if (slugProblem !== null) throw new RefusalError(`${checkAt}.appSlug: ${slugProblem}`);
    const check: RequiredCheck = { name: item.name as string, appSlug: item.appSlug as string };
    if (Object.hasOwn(item, "workflowPath")) {
      if (item.appSlug === CODE_SCANNING_APP_SLUG) {
        throw new RefusalError(`${checkAt}.workflowPath: must be absent on a code-scanning check, which has no workflow`);
      }
      const pathProblem = workflowPathProblem(item.workflowPath);
      if (pathProblem !== null) throw new RefusalError(`${checkAt}.workflowPath: ${pathProblem}`);
      check.workflowPath = item.workflowPath as string;
    }
    // Keyed on name and app alone, workflow aside: runs are matched on those two, so two checks
    // sharing them would be satisfied by the same runs.
    const pair = JSON.stringify([check.name, check.appSlug]);
    if (seen.has(pair)) throw new RefusalError(`${checkAt}: duplicates an earlier name and appSlug pair`);
    seen.add(pair);
    return check;
  });
  // A code-scanning check runs no tests, so it can never be the whole of a repository's verification.
  if (!checks.some((check) => check.appSlug === ACTIONS_APP_SLUG)) {
    throw new RefusalError(`${at}: must include at least one "${ACTIONS_APP_SLUG}" check`);
  }
  return checks;
}

function repoEntryAt(value: unknown, at: string, apps: ReadonlySet<string> | undefined): RepoPolicy {
  const raw = objectAt(value, at, [
    "repo",
    "app",
    "mode",
    "mergeGuard",
    "ciWorkflowPath",
    "requiredChecks",
    "powershellSuiteCoverage",
    "cannotVouchAdd",
    "livingDocs",
    "projectStandards",
    "docsVerdictLine",
    "maxDiffBytes",
    "dailyModelRuns",
  ]);
  const app = stringAt(raw.app, `${at}.app`, (text) => APP_NAME_RE.test(text) && (apps === undefined || apps.has(text)), "must name a key of apps");
  if (raw.mode !== "comment-only" && raw.mode !== "post") throw new RefusalError(`${at}.mode: must be "comment-only" or "post"`);
  if (raw.mergeGuard !== "off" && raw.mergeGuard !== "on") throw new RefusalError(`${at}.mergeGuard: must be "off" or "on"`);
  const workflowProblem = workflowPathProblem(raw.ciWorkflowPath);
  if (workflowProblem !== null) throw new RefusalError(`${at}.ciWorkflowPath: ${workflowProblem}`);
  const projectStandards = pathsAt(raw.projectStandards, `${at}.projectStandards`, { dirPrefix: false });
  if (projectStandards.length === 0) throw new RefusalError(`${at}.projectStandards: must be a non-empty array`);
  return {
    repo: repoAt(raw.repo, `${at}.repo`),
    app,
    mode: raw.mode,
    mergeGuard: raw.mergeGuard,
    ciWorkflowPath: raw.ciWorkflowPath as string,
    requiredChecks: requiredChecksAt(raw.requiredChecks, `${at}.requiredChecks`),
    powershellSuiteCoverage: booleanAt(raw.powershellSuiteCoverage, `${at}.powershellSuiteCoverage`),
    cannotVouchAdd: pathsAt(raw.cannotVouchAdd, `${at}.cannotVouchAdd`, { dirPrefix: true }),
    livingDocs: pathsAt(raw.livingDocs, `${at}.livingDocs`, { dirPrefix: false }),
    projectStandards,
    docsVerdictLine: booleanAt(raw.docsVerdictLine, `${at}.docsVerdictLine`),
    maxDiffBytes: integerAt(raw.maxDiffBytes, `${at}.maxDiffBytes`, 1, MAX_DIFF_BYTES),
    dailyModelRuns: integerAt(raw.dailyModelRuns, `${at}.dailyModelRuns`, 1, 1000),
  };
}

// One entry on its own, or a RefusalError. `apps` holds the names the file declares. Without it the
// name is checked for shape only, for a caller handed an entry of a file already validated whole.
export function parseRepoEntry(value: unknown, apps?: ReadonlySet<string>): RepoPolicy {
  return deepFreeze(repoEntryAt(value, "entry", apps));
}

function appsAt(value: unknown): Record<string, AppConfig> {
  if (!isPlainObject(value)) throw new RefusalError("apps: must be an object");
  return Object.fromEntries(
    Object.entries(value).map(([name, raw], i) => {
      if (!APP_NAME_RE.test(name)) throw new RefusalError(`apps[${i}]: must be named with 1 to 40 lowercase letters, digits and hyphens`);
      const app = objectAt(raw, `apps[${i}]`, ["appIdRef", "keyRef", "botUserId"]);
      return [
        name,
        {
          appIdRef: opRefAt(app.appIdRef, `apps[${i}].appIdRef`),
          keyRef: opRefAt(app.keyRef, `apps[${i}].keyRef`),
          botUserId: integerAt(app.botUserId, `apps[${i}].botUserId`, 1, Number.MAX_SAFE_INTEGER),
        },
      ];
    }),
  );
}

function reposAt(value: unknown, apps: ReadonlySet<string>): RepoPolicy[] {
  if (!Array.isArray(value) || value.length === 0) throw new RefusalError("repos: must be a non-empty array");
  const seen = new Set<string>();
  return value.map((item: unknown, i) => {
    const policy = repoEntryAt(item, `repos[${i}]`, apps);
    const folded = policy.repo.toLowerCase();
    if (seen.has(folded)) throw new RefusalError(`repos[${i}].repo: duplicates an earlier entry, case-insensitively`);
    seen.add(folded);
    return policy;
  });
}

// JSON.parse keeps the last of two duplicate keys without a word. Every string literal followed by
// a colon is a key in valid JSON, so the raw text holding more keys than the parsed tree means a
// duplicate collapsed somewhere. With the escapes gone, every quote left opens or closes a string, so
// splitting there puts what follows each string at the even positions after the first. One pattern for a
// whole string is not used, because its repeated group stops matching on a very long one.
function rawKeyCount(raw: string): number {
  return raw
    .replace(/\\./g, "")
    .split('"')
    .filter((part, i) => i > 0 && i % 2 === 0 && /^\s*:/.test(part)).length;
}

function parsedKeyCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + parsedKeyCount(item), 0);
  if (isPlainObject(value)) return Object.keys(value).reduce((sum, key) => sum + 1 + parsedKeyCount(value[key]), 0);
  return 0;
}

// Whether raw repeats a key inside one object, of which parsed, its JSON.parse result, kept only the last.
export function hasRepeatedKey(raw: string, parsed: unknown): boolean {
  return rawKeyCount(raw) !== parsedKeyCount(parsed);
}

function parseWholeFile(raw: string): HubConfig {
  // An editor may save the file with a leading byte-order mark, which JSON.parse refuses.
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RefusalError("the file is not valid JSON");
  }
  if (hasRepeatedKey(text, parsed)) throw new RefusalError("the file repeats a key inside one object");
  const top = objectAt(parsed, "(top level)", [
    "version",
    "harness",
    "pollSeconds",
    "apps",
    "modelCredentialRef",
    "identityRef",
    "publicScanRef",
    "guardReadAccount",
    "repos",
  ]);
  if (top.version !== 1) throw new RefusalError("version: must be 1");
  const harness = objectAt(top.harness, "harness", ["repo", "pin"]);
  const apps = appsAt(top.apps);
  return {
    version: 1,
    harness: {
      repo: repoAt(harness.repo, "harness.repo"),
      pin: stringAt(harness.pin, "harness.pin", (value) => SHA_RE.test(value), "must be a 40-character lowercase hex commit SHA"),
    },
    pollSeconds: integerAt(top.pollSeconds, "pollSeconds", 60, 3600),
    apps,
    modelCredentialRef: opRefAt(top.modelCredentialRef, "modelCredentialRef"),
    identityRef: opRefAt(top.identityRef, "identityRef"),
    publicScanRef: opRefAt(top.publicScanRef, "publicScanRef"),
    guardReadAccount: stringAt(top.guardReadAccount, "guardReadAccount", (value) => GITHUB_LOGIN_RE.test(value), "must be a GitHub login"),
    repos: reposAt(top.repos, new Set(Object.keys(apps))),
  };
}

// Pure validation of the file's text. Every error maps to an invalid file, not only RefusalError:
// deep nesting can overflow the stack in JSON.parse or in the key count with a RangeError, and the
// CLI must still print its structured refusal rather than crash.
export function parseHubConfig(raw: string): HubConfigLoad {
  try {
    return { ok: true, config: deepFreeze(parseWholeFile(raw)) };
  } catch (error) {
    if (error instanceof RefusalError) return { ok: false, reason: error.message };
    return { ok: false, reason: "the file could not be checked, for example because it nests too deeply" };
  }
}

// Path checks, then parseHubConfig. The size and kind are checked on the open descriptor the text is
// read from, so the file cannot be swapped between the check and the read.
export function loadHubConfig(path: string, fs: Partial<PolicyFsOps> = {}): HubConfigLoad {
  const location = checkOutsideCheckout(path, "file", fs);
  if (!location.ok) return { ok: false, reason: `the file ${location.reason}` };
  const tooLarge = { ok: false, reason: `the file is larger than ${MAX_HUB_CONFIG_BYTES} bytes` } as const;
  let raw: string;
  try {
    const fd = openSync(location.real, "r");
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return { ok: false, reason: "the file is not a regular file" };
      if (stat.size > MAX_HUB_CONFIG_BYTES) return tooLarge;
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return { ok: false, reason: "the file cannot be read" };
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_HUB_CONFIG_BYTES) return tooLarge;
  return parseHubConfig(raw);
}

// The policy for one review and the bot user id of the App that posts it, or a RefusalError. Lookup is
// exact, case included, the same as github.ts's head-repository check.
export function resolveReviewer(
  repo: string,
  configPath: string,
  load: (path: string) => HubConfigLoad = (path) => loadHubConfig(path),
): { policy: RepoPolicy; botUserId: number } {
  const loaded = load(configPath);
  if (!loaded.ok) throw new RefusalError(`refusing to review: the hub config is invalid (${loaded.reason}). Nothing was read or posted`);
  const policy = loaded.config.repos.find((candidate) => candidate.repo === repo);
  if (policy === undefined) {
    throw new RefusalError("refusing to review: the hub config has no entry for this repository (lookup is exact, case included). Nothing was read or posted");
  }
  // The file is refused unless every entry's app is one it declares.
  return { policy, botUserId: loaded.config.apps[policy.app]!.botUserId };
}

export function resolvePolicy(...args: Parameters<typeof resolveReviewer>): RepoPolicy {
  return resolveReviewer(...args).policy;
}
