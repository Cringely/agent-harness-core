// Tests for tools/pr-review/ci-pins.ts over in-memory files. At the head commit every file here is
// the pull request author's text, so beside finding an unpinned reference these pin two things: a
// file the scan cannot follow or read is a problem, never a clean result, and no problem string
// carries text from the files.

import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collectPinProblems, collectSidePinProblems, localTargets, parseUses, pinProblem } from "../tools/pr-review/ci-pins";
import { EXAMPLE_POLICY } from "./pr-review-policy-fixture";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CI = ".github/workflows/ci.yml";
const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const PINNED = `actions/checkout@${SHA}`;
const DIGEST = `sha256:${"a".repeat(64)}`;

const UNPINNED = "an external reference is not pinned to a full commit SHA";
const NO_DIGEST = "a container image is not pinned to a digest";
const UNFOLLOWABLE = "a local reference has a path this check cannot follow";
const MISSING = "a workflow or local action file is missing";
const BOTH = "a local action folder holds both action.yml and action.yaml";
const UNREADABLE = "a file cannot be read as a workflow or an action";
const TOO_SLOW = "the files take too long to parse";

const reader = (files: Record<string, string>) => (path: string) => Promise.resolve(Object.hasOwn(files, path) ? files[path]! : null);
const job = (...uses: string[]) => `jobs:\n  a:\n    steps:\n${uses.map((u) => `      - uses: ${JSON.stringify(u)}\n`).join("")}`;
const composite = (...uses: string[]) => `runs:\n  using: composite\n  steps:\n${uses.map((u) => `    - uses: ${JSON.stringify(u)}\n`).join("")}`;
const scan = (files: Record<string, string>, maxFiles?: number) => collectPinProblems(reader(files), CI, maxFiles);
// Pinned and valid, and minutes of parsing at 48,000 characters: one wide mapping, merged over and over.
const slowYaml = (mergeKey: string, chars = 48_000) => {
  let text = "x: &a {";
  for (let i = 0; text.length < chars / 2; i++) text += `k${i}: 1,`;
  text += `}\njobs:\n  a:\n    ${mergeKey}: [`;
  while (text.length < chars) text += "*a,";
  return `${text}]\n`;
};

describe("pinProblem()", () => {
  test.each([
    "actions/checkout@v4",
    "actions/checkout@main",
    "actions/checkout@3d3c42e",
    "docker://alpine:3.20",
    "actions/checkout",
    "",
    `actions/checkout@${SHA.toUpperCase()}`,
    `actions/checkout@${SHA}0`,
    `actions/checkout@${SHA}\n`,
    `actions/checkout@v4@${SHA}`,
    `actions@${SHA}`,
    `../actions/checkout@${SHA}`,
    `actions/checkout/../../other/repo@${SHA}`,
    `actions\\checkout@${SHA}`,
    `\${{ matrix.owner }}/checkout@${SHA}`,
    "actions/checkout@${{ env.SHA }}",
    `docker://alpine@sha256:${"A".repeat(64)}`,
    `docker://alpine@sha256:${"a".repeat(63)}`,
    `docker://alpine:${"a".repeat(64)}`,
    `docker://@${DIGEST}`,
    `DOCKER://alpine:3.20`,
  ])("%j is unpinned", (uses) => expect(pinProblem(uses)).not.toBeNull());

  test.each([
    PINNED,
    `owner/repo/some/dir@${SHA}`,
    `owner/repo/.github/workflows/x.yml@${SHA}`,
    `docker://alpine@${DIGEST}`,
    `docker://ghcr.io/owner/image:3.20@${DIGEST}`,
    `docker://localhost:5000/image@${DIGEST}`,
    "./.github/actions/setup",
    "./.github/workflows/inner.yml",
    "./",
  ])("%j passes", (uses) => expect(pinProblem(uses)).toBeNull());
});

// Every local reference either has a file to scan or is a problem, never neither.
describe("localTargets()", () => {
  test.each([
    ["./.github/workflows/x.yml", ".github/workflows/x.yml"],
    ["./.github/workflows/x.yaml", ".github/workflows/x.yaml"],
    ["./.github/actions/setup", ".github/actions/setup/action.yml"],
    ["./.github/actions/setup/", ".github/actions/setup/action.yml"],
    ["./.github/workflows/dir/x.yml", ".github/workflows/dir/x.yml/action.yml"],
    ["./", "action.yml"],
  ])("%j is read from %s", (uses, target) => {
    expect(localTargets([PINNED, uses])).toEqual([target]);
    expect(pinProblem(uses)).toBeNull();
  });

  test.each([
    "./../other",
    "./a/../../b",
    "./a/./b",
    "./a//b",
    ".//a",
    "./..",
    ".",
    "..",
    ".\\a",
    "./a\\..\\b",
    "./a%2f..",
    "./${{ matrix.action }}",
    "./a\nb",
    `./${"a".repeat(300)}`,
  ])("%j is a problem and is never read", (uses) => {
    expect(localTargets([uses])).toEqual([]);
    expect(pinProblem(uses)).not.toBeNull();
  });
});

describe("parseUses()", () => {
  test("reads job references, step references, composite steps and a docker action's image", () => {
    expect(parseUses("jobs:\n  a:\n    uses: one\n  b:\n    steps:\n      - run: x\n      - uses: two\n")).toEqual(["one", "two"]);
    expect(parseUses("runs:\n  using: composite\n  steps:\n    - uses: three\n")).toEqual(["three"]);
    expect(parseUses("runs: { using: docker, image: 'docker://alpine:3.20' }")).toEqual(["docker://alpine:3.20"]);
    expect(parseUses("runs: { using: Docker, image: 'DOCKER://alpine:3.20' }")).toEqual(["DOCKER://alpine:3.20"]);
    expect(parseUses("runs: { using: docker, image: Dockerfile }")).toEqual([]);
    expect(parseUses("runs: { using: node24, main: index.js }")).toEqual([]);
  });

  // Written as the docker:// form of the same image, so no value can be read as an action or a path.
  test("reads a job's container and its services' images", () => {
    expect(parseUses("jobs: { a: { container: 'node:22' } }")).toEqual(["docker://node:22"]);
    expect(parseUses("jobs: { a: { container: { image: 'node:22', env: { image: x } } } }")).toEqual(["docker://node:22"]);
    expect(parseUses("jobs: { a: { services: { db: { image: 'postgres:18' }, __proto__: { image: 'redis:8' } } } }").sort()).toEqual(["docker://postgres:18", "docker://redis:8"]);
    expect(parseUses("jobs: { a: { container: '', services: {} } }")).toEqual(["docker://"]);
    expect(parseUses("x-c: &c { image: 'node:22' }\njobs: { a: { container: *c }, b: { container: { <<: *c } } }")).toEqual(["docker://node:22", "docker://node:22"]);
  });

  test("reads through an alias, a merge key and a job named like an object's prototype", () => {
    expect(parseUses("jobs:\n  a: { steps: &s [{ uses: x/y@v1 }] }\n  b: { steps: *s }\n")).toContain("x/y@v1");
    expect(parseUses("x-step: &s { uses: x/y@v1 }\njobs: { a: { steps: [{ <<: *s, name: n }] } }")).toEqual(["x/y@v1"]);
    expect(parseUses("jobs:\n  __proto__:\n    uses: x/y@v1\n")).toEqual(["x/y@v1"]);
  });

  test.each([
    ["broken YAML", "jobs: ["],
    ["an empty file", ""],
    ["two documents", `${job(PINNED)}---\n${job("x/y@v1")}`],
    ["a list", "- uses: x/y@v1"],
    ["neither jobs nor runs", "name: x"],
    ["jobs that is blank", "jobs:\n"],
    ["a job that is not a mapping", "jobs: { a: [] }"],
    ["steps that is not a list", "jobs: { a: { steps: { uses: x } } }"],
    ["a step that is not a mapping", "jobs: { a: { steps: [uses] } }"],
    ["a step reference that is a number", "jobs: { a: { steps: [{ uses: 1.0 }] } }"],
    ["a blank job reference", "jobs: { a: { uses: } }"],
    ["a list as a reference", "jobs: { a: { uses: [x/y@v1] } }"],
    ["runs that is not a mapping", "runs: docker"],
    ["a docker image that is not a string", "runs: { using: docker, image: [x] }"],
    ["a blank container", "jobs: { a: { container: } }"],
    ["a container that is a number", "jobs: { a: { container: 1.0 } }"],
    ["a container that is a list", "jobs: { a: { container: [x] } }"],
    ["a container with no image", "jobs: { a: { container: { env: {} } } }"],
    ["a container image that is not a string", "jobs: { a: { container: { image: [x] } } }"],
    ["blank services", "jobs: { a: { services: } }"],
    ["services that are an expression", "jobs: { a: { services: '${{ x }}' } }"],
    ["services that are a list", "jobs: { a: { services: [{ image: x }] } }"],
    ["a service that is a string", "jobs: { a: { services: { db: 'postgres:18' } } }"],
    ["a service with no image", "jobs: { a: { services: { db: { ports: [] } } } }"],
    ["a service image that is a number", "jobs: { a: { services: { db: { image: 18 } } } }"],
    ["a wrongly cased jobs", "Jobs: { a: { uses: x/y@v1 } }\nruns: {}"],
    ["a wrongly cased runs", "jobs: {}\nRUNS: { using: composite }"],
    ["a job's wrongly cased uses", "jobs: { a: { Uses: x/y@v1 } }"],
    ["a job's wrongly cased steps", "jobs: { a: { Steps: [{ uses: x/y@v1 }] } }"],
    ["a job's wrongly cased container", "jobs: { a: { Container: 'node:22' } }"],
    ["a job's wrongly cased services", "jobs: { a: { SERVICES: { db: { image: x } } } }"],
    ["a step's wrongly cased uses", "jobs: { a: { steps: [{ uSes: x/y@v1 }] } }"],
    ["a wrongly cased key beside the right one", `jobs: { a: { steps: [{ uses: '${PINNED}', USES: x/y@v1 }] } }`],
    ["a wrongly cased key from a merge", "x-s: &s { Uses: x/y@v1 }\njobs: { a: { steps: [{ <<: *s }] } }"],
    ["a container's wrongly cased image", `jobs: { a: { container: { image: 'node@${DIGEST}', Image: x } } }`],
    ["a service's wrongly cased image", `jobs: { a: { services: { db: { image: 'node@${DIGEST}', Image: x } } } }`],
    ["a wrongly cased using", "runs: { Using: docker, image: 'docker://alpine:3.20' }"],
    ["a composite action's wrongly cased steps", "runs: { using: composite, Steps: [{ uses: x/y@v1 }] }"],
    ["a docker action's wrongly cased image", "runs: { using: docker, image: Dockerfile, Image: 'docker://alpine:3.20' }"],
    ["nesting too deep to parse", `jobs: ${"[".repeat(50_000)}`],
  ])("throws on %s", (_label, text) => expect(() => parseUses(text)).toThrow());

  test("a name the author chooses and a key this does not read may have any case", () => {
    const text = `Name: n\njobs: { Uses: { Env: { USES: x }, services: { IMAGE: { image: 'node:22' } }, steps: [{ uses: '${PINNED}', with: { Uses: x } }] } }`;
    expect(parseUses(text)).toEqual([PINNED, "docker://node:22"]);
  });

  // The runner ends the comment at the first three and runs the step after them. A NUL shows a UTF-16
  // file, which the runner decodes as one. Bun reads on, so the step would go unseen.
  test.each([
    ["a next line character", 0x0085],
    ["a line separator", 0x2028],
    ["a paragraph separator", 0x2029],
    ["a NUL", 0x0000],
  ])("throws on %s in a comment", (_label, code) => {
    const hidden = (char: string) => `${composite(PINNED)}    # note${char}    - uses: x/y@v1\n`;
    expect(parseUses(hidden(" "))).toEqual([PINNED]);
    expect(() => parseUses(hidden(String.fromCharCode(code)))).toThrow();
  });
});

describe("collectPinProblems()", () => {
  test("a pinned workflow has no problem", async () => {
    expect(await scan({ [CI]: job(PINNED, `docker://alpine@${DIGEST}`) })).toEqual([]);
  });

  test("unpinned references are counted by kind, each kind named with the configured workflow", async () => {
    expect(await scan({ [CI]: job("x/y@v1", PINNED, "x/z@main", "docker://alpine:3.20") })).toEqual([
      `${CI}: ${UNPINNED} (2 times)`,
      `${CI}: ${NO_DIGEST}`,
    ]);
    expect(await scan({ [CI]: job("x/y@v1", "x/y@v1") })).toEqual([`${CI}: ${UNPINNED} (2 times)`]);
  });

  test("an unpinned reference inside a local reusable workflow is found", async () => {
    const files = { [CI]: "jobs:\n  a:\n    uses: ./.github/workflows/inner.yml\n", ".github/workflows/inner.yml": job("x/y@v1") };
    expect(await scan(files)).toEqual([`${CI}: ${UNPINNED}`]);
  });

  test("an unpinned reference inside a local composite action is found", async () => {
    const files = { [CI]: job("./.github/actions/setup"), ".github/actions/setup/action.yml": composite("x/y@v1") };
    expect(await scan(files)).toEqual([`${CI}: ${UNPINNED}`]);
  });

  test("a chain of local files is followed to its end", async () => {
    const files = {
      [CI]: "jobs:\n  a:\n    uses: ./.github/workflows/inner.yml\n",
      ".github/workflows/inner.yml": job("./one"),
      "one/action.yml": composite("./two"),
      "two/action.yml": composite("x/y@v1"),
    };
    expect(await scan(files)).toEqual([`${CI}: ${UNPINNED}`]);
  });

  test("a local action whose metadata file is action.yaml is read, not reported missing", async () => {
    expect(await scan({ [CI]: job("./setup"), "setup/action.yaml": composite(PINNED) })).toEqual([]);
    expect(await scan({ [CI]: job("./setup"), "setup/action.yaml": composite("x/y@v1") })).toEqual([`${CI}: ${UNPINNED}`]);
  });

  test("a local action folder that holds both metadata files is a problem, whatever the two say", async () => {
    const files = { [CI]: job("./setup"), "setup/action.yml": composite(PINNED), "setup/action.yaml": composite(PINNED) };
    expect(await scan(files)).toEqual([`${CI}: ${BOTH}`]);
    expect(await scan({ ...files, "setup/action.yml": composite("x/y@v1") })).toEqual([`${CI}: ${BOTH}`, `${CI}: ${UNPINNED}`]);
  });

  test("a local docker action whose runs.image is a tagged docker:// image is unpinned", async () => {
    const files = { [CI]: job("./image"), "image/action.yml": 'runs: { using: docker, image: "docker://alpine:3.20" }' };
    expect(await scan(files)).toEqual([`${CI}: ${NO_DIGEST}`]);
  });

  describe.each([
    ["a container", (image: string) => `{ container: ${JSON.stringify(image)} }`],
    ["a container's image", (image: string) => `{ container: { image: ${JSON.stringify(image)} } }`],
    ["a service's image", (image: string) => `{ services: { db: { image: ${JSON.stringify(image)} } } }`],
  ])("%s", (_label, body) => {
    test.each([`alpine@${DIGEST}`, `ghcr.io/owner/image:3.20@${DIGEST}`, `localhost:5000/image@${DIGEST}`])("%s passes", async (image) => {
      expect(await scan({ [CI]: `jobs: { a: ${body(image)} }` })).toEqual([]);
    });

    // The last ones would pass, or be looked for as a file, if a container were read as `uses` is.
    test.each(["alpine", "alpine:3.20", "", "${{ matrix.image }}", `\${{ matrix.image }}@${DIGEST}`, "docker://alpine:3.20", PINNED, "./", "./setup"])("%j has no digest", async (image) => {
      expect(await scan({ [CI]: `jobs: { a: ${body(image)} }`, "setup/action.yml": composite(PINNED) })).toEqual([`${CI}: ${NO_DIGEST}`]);
    });
  });

  test("a container in a local reusable workflow is found", async () => {
    const files = { [CI]: "jobs:\n  a:\n    uses: ./.github/workflows/inner.yml\n", ".github/workflows/inner.yml": "jobs: { a: { container: 'node:22' } }" };
    expect(await scan(files)).toEqual([`${CI}: ${NO_DIGEST}`]);
  });

  test("a missing workflow or local target is a problem", async () => {
    expect(await scan({})).toEqual([`${CI}: ${MISSING}`]);
    expect(await scan({ [CI]: job("./gone", "./.github/workflows/gone.yml") })).toEqual([`${CI}: ${MISSING} (2 times)`]);
  });

  test("unparseable YAML is a problem, in the workflow or in a file it calls", async () => {
    expect(await scan({ [CI]: "jobs: [" })).toEqual([`${CI}: ${UNREADABLE}`]);
    expect(await scan({ [CI]: job("./setup"), "setup/action.yml": "runs: [" })).toEqual([`${CI}: ${UNREADABLE}`]);
  });

  test("a local path that leaves the repository is a problem and is never read", async () => {
    const reads: string[] = [];
    const read = (path: string) => (reads.push(path), Promise.resolve(path === CI ? job("./../../other/contents") : null));
    expect(await collectPinProblems(read, CI)).toEqual([`${CI}: ${UNFOLLOWABLE}`]);
    expect(reads).toEqual([CI]);
  });

  test("files that call themselves or each other are each read once", async () => {
    const reads: string[] = [];
    const files: Record<string, string> = {
      [CI]: `jobs:\n  a:\n    uses: ./${CI}\n  b:\n    steps:\n      - uses: ./one\n`,
      "one/action.yml": composite("./two"),
      "two/action.yml": composite("./one"),
    };
    const read = (path: string) => (reads.push(path), reader(files)(path));
    expect(await collectPinProblems(read, CI)).toEqual([]);
    expect(reads).toEqual([CI, "one/action.yml", "one/action.yaml", "two/action.yml", "two/action.yaml"]);
  });

  // The workflow and `count` local actions.
  const withActions = (count: number) => {
    const names = Array.from({ length: count }, (_, i) => `a${i}`);
    return { [CI]: job(...names.map((n) => `./${n}`)), ...Object.fromEntries(names.map((n) => [`${n}/action.yml`, composite(PINNED)])) };
  };

  test("more files than the cap is a problem, and exactly the cap is not", async () => {
    expect(await scan(withActions(19))).toEqual([]);
    expect(await scan(withActions(20))).toEqual([`${CI}: there are more than 20 files to scan`]);
    expect(await scan(withActions(2), 3)).toEqual([]);
    expect(await scan(withActions(3), 3)).toEqual([`${CI}: there are more than 3 files to scan`]);
  }, 60_000);

  test("more text than the cap is a problem, across all files, and is not parsed", async () => {
    const pad = `# ${"x".repeat(40_000)}\n`;
    const tooLong = `${CI}: there is more text to scan than this check reads`;
    expect(await scan({ [CI]: pad + job(PINNED) })).toEqual([]);
    expect(await scan({ [CI]: pad + job("./setup"), "setup/action.yml": pad + composite("x/y@v1") })).toEqual([tooLong]);
    expect(await scan({ [CI]: pad + pad + job("x/y@v1") })).toEqual([tooLong]);
  });

  test.each(["<<", '"<<"', '"\\x3c<"'])("a file that parses too slowly is stopped and is a problem, merge key %s", async (mergeKey) => {
    expect(await scan({ [CI]: slowYaml(mergeKey, 1_000) })).toEqual([]);
    const started = performance.now();
    expect(await collectPinProblems(reader({ [CI]: slowYaml(mergeKey) }), CI, 20, { remainingMs: 1_000 })).toEqual([`${CI}: ${TOO_SLOW}`]);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);

  // Bun loads a preload named in BUN_OPTIONS, or in a bunfig.toml where it starts. This one ends the
  // process, so a parse that got either would report the file as unreadable.
  test("parsing takes nothing from the caller's environment or directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-pins-test-"));
    const cwd = process.cwd();
    const options = process.env.BUN_OPTIONS;
    try {
      writeFileSync(join(dir, "exit.ts"), "process.exit(7);\n");
      writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./exit.ts"]\n');
      process.chdir(dir);
      expect(await scan({ [CI]: job(PINNED) })).toEqual([]);
      process.chdir(cwd);
      process.env.BUN_OPTIONS = `--preload=${join(dir, "exit.ts").replaceAll("\\", "/")}`;
      expect(await scan({ [CI]: job(PINNED) })).toEqual([]);
    } finally {
      process.chdir(cwd);
      if (options === undefined) delete process.env.BUN_OPTIONS;
      else process.env.BUN_OPTIONS = options;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a read that fails is an error, not a missing file", async () => {
    await expect(collectPinProblems(() => Promise.reject(new Error("HTTP 500")), CI)).rejects.toThrow("HTTP 500");
  });

  test("no problem carries text from the files", async () => {
    const files = {
      [CI]: job("MARKER/y@v1", "docker://MARKER:1", "./../MARKER", "./MARKER", "./broken-MARKER", "./deep-MARKER"),
      "broken-MARKER/action.yml": "MARKER: [",
      "deep-MARKER/action.yml": composite("MARKER@MARKER"),
    };
    const problems = await scan(files);
    expect(problems).toEqual([UNPINNED + " (2 times)", NO_DIGEST, UNFOLLOWABLE, MISSING, UNREADABLE].map((reason) => `${CI}: ${reason}`));
  });

  test("this repository's own test.yml is fully pinned", async () => {
    const read = (p: string) => Promise.resolve(existsSync(join(REPO_ROOT, p)) ? readFileSync(join(REPO_ROOT, p), "utf8") : null);
    expect(await collectPinProblems(read, ".github/workflows/test.yml")).toEqual([]);
  });

  test("that same text with a tagged container added to its first job is not", async () => {
    const text = readFileSync(join(REPO_ROOT, ".github/workflows/test.yml"), "utf8");
    const changed = text.replace(/^( *)runs-on: .*/m, "$&\n$1container: alpine:3.20");
    expect(changed).not.toBe(text);
    expect(await scan({ [CI]: text })).toEqual([]);
    expect(await scan({ [CI]: changed })).toEqual([`${CI}: ${NO_DIGEST}`]);
  });
});

describe("collectSidePinProblems()", () => {
  const DOCS = ".github/workflows/docs.yml";
  const policy = {
    ...EXAMPLE_POLICY,
    ciWorkflowPath: CI,
    requiredChecks: [
      { name: "a", appSlug: "github-actions" },
      { name: "b", appSlug: "github-actions", workflowPath: DOCS },
    ],
  };
  const good = { [CI]: job(PINNED), [DOCS]: job(PINNED) };

  test("a workflow pinned at base and loosened to a tag at head reports a head problem", async () => {
    const problems = await collectSidePinProblems(policy, { base: reader(good), head: reader({ ...good, [CI]: job("actions/checkout@v4") }) });
    expect(problems).toEqual([`head: ${CI}: ${UNPINNED}`]);
  });

  test("a workflow unpinned at base and pinned at head reports a base problem", async () => {
    const problems = await collectSidePinProblems(policy, { base: reader({ ...good, [CI]: job("actions/checkout@v4") }), head: reader(good) });
    expect(problems).toEqual([`base: ${CI}: ${UNPINNED}`]);
  });

  test("a required check's own workflow is scanned as well as ciWorkflowPath", async () => {
    const problems = await collectSidePinProblems(policy, { base: reader(good), head: reader({ ...good, [DOCS]: job("x/y@v1") }) });
    expect(problems).toEqual([`head: ${DOCS}: ${UNPINNED}`]);
  });

  test("a reusable workflow that exists only at the head is followed there", async () => {
    const head = { ...good, [CI]: "jobs:\n  a:\n    uses: ./.github/workflows/new.yml\n", ".github/workflows/new.yml": job("x/y@v1") };
    expect(await collectSidePinProblems(policy, { base: reader(good), head: reader(head) })).toEqual([`head: ${CI}: ${UNPINNED}`]);
  });

  test("one slow file at the head uses up the time for the rest of the head, and never the base's", async () => {
    const head = { ...good, [CI]: slowYaml("<<") };
    const problems = await collectSidePinProblems(policy, { base: reader(good), head: reader(head) }, { remainingMs: 4_000 });
    expect(problems).toEqual([`head: ${CI}: ${TOO_SLOW}`, `head: ${DOCS}: ${TOO_SLOW}`]);
  }, 60_000);

  // GitHub runs a merge of the two commits, so a file one side calls can run as the other side has it.
  describe("a local file only one side's workflow calls", () => {
    const calls = (...names: string[]) => ({ ...good, [CI]: job(...names.map((name) => `./${name}`)) });
    const action = (name: string, ...uses: string[]) => ({ [`${name}/action.yml`]: composite(...uses) });
    const sides = (base: Record<string, string>, head: Record<string, string>, budget?: { remainingMs: number }) =>
      collectSidePinProblems(policy, { base: reader(base), head: reader(head) }, budget);

    test("is read at the head when the base calls it, and at the base when the head does", async () => {
      const pinned = action("s", PINNED);
      const loose = action("s", "x/y@v1");
      expect(await sides({ ...calls("s"), ...pinned }, { ...good, ...loose })).toEqual([`head: ${CI}: ${UNPINNED}`]);
      expect(await sides({ ...good, ...loose }, { ...calls("s"), ...pinned })).toEqual([`base: ${CI}: ${UNPINNED}`]);
      expect(await sides({ ...calls("s"), ...pinned }, { ...good, ...pinned })).toEqual([]);
    });

    test("is no problem when the other side does not have it", async () => {
      expect(await sides({ ...calls("s"), ...action("s", PINNED) }, good)).toEqual([]);
      expect(await sides(good, { ...calls("s"), ...action("s", PINNED) })).toEqual([]);
    });

    // The merge has the base's deletion and the head's edit, so GitHub runs the loosened action.yaml.
    test("is a problem at the head when the base deletes action.yml and the head loosens the action.yaml beside its own", async () => {
      const base = { ...calls("s"), "s/action.yaml": composite(PINNED) };
      const head = { ...calls("s"), ...action("s", PINNED), "s/action.yaml": composite("x/y@v1") };
      expect(await sides(base, head)).toEqual([`head: ${CI}: ${BOTH}`]);
      expect(await sides(base, { ...good, ...head, [CI]: good[CI]! })).toEqual([`head: ${CI}: ${BOTH}`]);
    });

    test("is a problem when the other side's copy cannot be read or parses too slowly", async () => {
      const base = { ...calls("s"), ...action("s", PINNED) };
      expect(await sides(base, { ...good, "s/action.yml": "runs: [" })).toEqual([`head: ${CI}: ${UNREADABLE}`]);
      expect(await sides(base, { ...good, "s/action.yml": slowYaml("<<") }, { remainingMs: 4_000 })).toEqual([`head: ${CI}: ${TOO_SLOW}`]);
    }, 60_000);

    test("is followed to the files that copy calls, on both sides", async () => {
      const base = { ...calls("s"), ...action("s", PINNED) };
      const head = { ...good, ...action("s", "./t") };
      expect(await sides(base, { ...head, ...action("t", "x/y@v1") })).toEqual([`head: ${CI}: ${UNPINNED}`]);
      expect(await sides({ ...base, ...action("t", "x/y@v1") }, { ...head, ...action("t", PINNED) })).toEqual([`base: ${CI}: ${UNPINNED}`]);
      // Missing where the file that calls it is, so the runner would take it from somewhere unscanned.
      expect(await sides(base, head)).toEqual([`head: ${CI}: ${MISSING}`]);
      expect(await sides({ ...calls("s", "t"), ...action("s", PINNED), ...action("t", PINNED) }, head)).toEqual([`head: ${CI}: ${MISSING}`]);
      expect(await sides({ ...calls("t", "s"), ...action("s", PINNED), ...action("t", PINNED) }, head)).toEqual([`head: ${CI}: ${MISSING}`]);
    }, 60_000);

    test("counts toward the other side's file cap", async () => {
      const names = (prefix: string) => Array.from({ length: 10 }, (_, i) => `${prefix}${i}`);
      const own = (prefix: string) => ({ ...calls(...names(prefix)), ...Object.assign({}, ...names(prefix).map((name) => action(name, PINNED))) });
      const tooMany = `${CI}: there are more than 20 files to scan`;
      expect(await sides(own("a"), own("b"))).toEqual([`base: ${tooMany}`, `head: ${tooMany}`]);
    }, 60_000);
  });
});

// Read from the timer that ends the parsing child, because waiting for a scan to run out of time would
// add its whole length to the suite. 20 seconds, less what starting the scan took.
test("a scan given no budget allows 20 seconds of parsing", async () => {
  const timer = spyOn(globalThis, "setTimeout");
  try {
    const files = reader({ [CI]: job(PINNED), [EXAMPLE_POLICY.ciWorkflowPath]: job(PINNED) });
    for (const run of [() => collectPinProblems(files, CI), () => collectSidePinProblems(EXAMPLE_POLICY, { base: files, head: files })]) {
      timer.mockClear();
      expect(await run()).toEqual([]);
      const longest = Math.max(...timer.mock.calls.map(([, delay]) => delay ?? 0));
      expect(longest).toBeGreaterThan(15_000);
      expect(longest).toBeLessThanOrEqual(20_000);
    }
  } finally {
    timer.mockRestore();
  }
});
