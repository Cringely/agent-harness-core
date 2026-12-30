// Pins what a pull request's workflows may hold. A sandbox pull request's branch is in this repository, so GitHub gives
// its workflow runs what it gives the owner's, and they run a change that nobody has read yet. So no workflow file
// may ask for a secret, a wider token, or an event that runs with the base branch's rights. The rules hold for every
// file in the folder, whatever starts it. A workflow that needs more changes this test, on purpose.

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseUses } from "../tools/pr-review/ci-pins";

const FOLDER = join(import.meta.dir, "..", ".github", "workflows");

const EVENTS = ["push", "pull_request"];
// Each was looked at for what it does with the job's own token, which every action can reach. Checkout reads the
// repository with it, setup-bun asks GitHub for the version of Bun.
const ACTIONS = ["actions/checkout", "oven-sh/setup-bun"];
// One name out of the github context. "github" alone, or a name built from parts, could be the token.
const HARMLESS = /^github(\.[a-z_]+)+$/;

type Map = Record<string, unknown>;
const isMap = (value: unknown): value is Map => typeof value === "object" && value !== null && !Array.isArray(value);
const readsOnly = (value: unknown) => isMap(value) && Object.entries(value).every(([name, right]) => name === "contents" && right === "read");

// Every key and every value that is text, with the key a value stands under.
function* texts(value: unknown, under = ""): Generator<{ under: string; text: string }> {
  if (typeof value === "string") yield { under, text: value };
  else if (Array.isArray(value)) for (const item of value) yield* texts(item, under);
  else if (isMap(value)) for (const [key, inner] of Object.entries(value)) {
    yield { under: "", text: key };
    yield* texts(inner, key);
  }
}

function problems(yaml: string): string[] {
  // Throws on a character that ends a line for GitHub's runner and not for Bun, which could hide a line from this test.
  try { parseUses(yaml); } catch { return ["is no workflow"]; }
  const file: unknown = Bun.YAML.parse(yaml);
  if (!isMap(file) || !isMap(file.jobs)) return ["is no workflow"];
  const found = new Set<string>();
  const events = typeof file.on === "string" ? [file.on] : Array.isArray(file.on) ? file.on : isMap(file.on) ? Object.keys(file.on) : [];
  if (events.length === 0 || !events.every((event) => EVENTS.includes(event))) found.add("starts on another event");
  if (!readsOnly(file.permissions) || !isMap(file.permissions) || file.permissions.contents !== "read") found.add("does not limit the token to contents: read");
  for (const job of Object.values(file.jobs)) {
    if (!isMap(job) || !Array.isArray(job.steps)) { found.add("has a job without steps of its own"); continue; }
    if ("permissions" in job && !readsOnly(job.permissions)) found.add("widens the token for a job");
    for (const step of job.steps) {
      if (!isMap(step)) { found.add("has a step that is no mapping"); continue; }
      if (step.uses === undefined) continue;
      const action = String(step.uses).split("@")[0]!, given = isMap(step.with) ? step.with : {};
      if (!ACTIONS.includes(action)) found.add("uses an action that nobody looked at");
      if (Object.keys(given).some((name) => /token|key|secret|password|registr/i.test(name))) found.add("hands an action a credential");
      // Without this, checkout leaves the token in the clone's git config, where the change under test can read it.
      if (action === "actions/checkout" && given["persist-credentials"] !== false) found.add("leaves the token in the checkout");
    }
  }
  for (const { under, text } of texts(file)) {
    if (/(GITHUB|GH)_TOKEN/i.test(text) || text === "secrets") found.add("names the token or a secret");
    const expressions = [...text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((match) => match[1]!.trim());
    if (expressions.some((e) => !HARMLESS.test(e) || e === "github.token")) found.add("has an expression that could hold a secret");
    // A condition is an expression without the braces.
    if (under === "if" && /secrets|token|toJSON|\[/i.test(text)) found.add("has an expression that could hold a secret");
  }
  return [...found];
}

describe("the workflows in this repository", () => {
  const names = readdirSync(FOLDER);

  test("the folder holds test.yml, and nothing but workflow files", () => {
    expect(names).toContain("test.yml");
    expect(names.filter((name) => !/\.ya?ml$/.test(name))).toEqual([]);
  });
  test.each(names)("%s asks for no secret and no wider token", (name) => {
    expect(problems(readFileSync(join(FOLDER, name), "utf8"))).toEqual([]);
  });
});

describe("a workflow is refused when it", () => {
  const GOOD = `on:
  push:
    branches: [master]
  pull_request:
permissions:
  contents: read
jobs:
  one:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-24.04
    env:
      HEAD_SHA: \${{ github.event.pull_request.head.sha }}
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000
        with:
          persist-credentials: false
      - run: bun test # no secrets here
`;
  test("(the good one passes)", () => expect(problems(GOOD)).toEqual([]));

  const STEP = "      - run: bun test # no secrets here\n";
  const cases: [string, string, string, string][] = [
    ["runs on pull_request_target", "  pull_request:\n", "  pull_request_target:\n", "starts on another event"],
    ["runs after another workflow", "  pull_request:\n", "  pull_request:\n  workflow_run:\n    workflows: [test]\n", "starts on another event"],
    ["names its event as text", GOOD.slice(0, GOOD.indexOf("permissions")), "on: pull_request_target\n", "starts on another event"],
    ["names its events as a list", GOOD.slice(0, GOOD.indexOf("permissions")), "on: [push, issue_comment]\n", "starts on another event"],
    ["sets no permissions", "permissions:\n  contents: read\n", "", "does not limit the token to contents: read"],
    ["asks for all permissions", "permissions:\n  contents: read\n", "permissions: write-all\n", "does not limit the token to contents: read"],
    ["may write contents", "  contents: read\n", "  contents: write\n", "does not limit the token to contents: read"],
    ["may write something else too", "  contents: read\n", "  contents: read\n  pull-requests: write\n", "does not limit the token to contents: read"],
    ["may ask for an identity token", "  contents: read\n", "  contents: read\n  id-token: write\n", "does not limit the token to contents: read"],
    ["widens the token for one job", "    runs-on:", "    permissions:\n      contents: write\n    runs-on:", "widens the token for a job"],
    ["gives one job every read right", "    runs-on:", "    permissions: read-all\n    runs-on:", "widens the token for a job"],
    ["calls another workflow", GOOD.slice(GOOD.indexOf("    if:")), "    uses: ./.github/workflows/other.yml\n    secrets: inherit\n", "has a job without steps of its own"],
    ["uses another action", STEP, "      - uses: someone/else@0000000000000000000000000000000000000000\n", "uses an action that nobody looked at"],
    ["uses an action of its own", STEP, "      - uses: ./tools/action\n", "uses an action that nobody looked at"],
    ["keeps the token in the checkout", "          persist-credentials: false\n", "          fetch-depth: 0\n", "leaves the token in the checkout"],
    ["hands an action a token", "          persist-credentials: false\n", "          persist-credentials: false\n          token: x\n", "hands an action a credential"],
    ["reads a secret", STEP, `${STEP}        env:\n          X: \${{ secrets.X }}\n`, "has an expression that could hold a secret"],
    ["reads a secret by an index", STEP, `${STEP}        env:\n          X: \${{ secrets['X'] }}\n`, "has an expression that could hold a secret"],
    ["reads the job's token", STEP, `${STEP}        env:\n          X: \${{ github.token }}\n`, "has an expression that could hold a secret"],
    ["reads the whole github context", STEP, `${STEP}        env:\n          X: \${{ toJSON(github) }}\n`, "has an expression that could hold a secret"],
    ["reads a secret inside a script", STEP, "      - run: |\n          echo one\n          echo ${{\n            secrets.X }}\n", "has an expression that could hold a secret"],
    ["reads a secret in a condition", "github.event_name == 'pull_request'", "secrets.X != ''", "has an expression that could hold a secret"],
    ["names the token", STEP, `${STEP}        env:\n          GH_TOKEN: x\n`, "names the token or a secret"],
  ];
  test.each(cases)("%s", (_what, from, to, problem) => {
    const changed = GOOD.replace(from, () => to);
    expect(changed).not.toBe(GOOD);
    expect(problems(changed)).toContain(problem);
  });
  test("hides a line behind a character that only the runner takes for a line end", () => {
    const hidden = GOOD.replace("# no secrets here", () => `# no${String.fromCharCode(0x85)}        env: {}`);
    expect(problems(hidden)).toEqual(["is no workflow"]);
  });
  test("is no workflow at all", () => expect(problems("on: push\n")).toEqual(["is no workflow"]));
});
