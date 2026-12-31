// Holds what keeps the required checks honest. A change that decides what they run has to touch a path
// with a code owner. Bun reads a jsconfig.json or tsconfig.json in the root, and one that sends every
// import to a file with process.exit(0) ends "bun test" with success and no test run. Gitleaks takes its
// rules and its exceptions from the other two files. No test can catch the first two from the inside,
// because with such a file in place no test runs. So this holds their lines in CODEOWNERS, and the step
// in CI that fails when a run left no report.

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOwned, parseCodeowners } from "../tools/publish/codeowners";
import { posixBash } from "./posix-sh";

const ROOT = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

test.each(["jsconfig.json", "tsconfig.json", ".gitleaks.toml", ".gitleaksignore"])("%s has a code owner", (path) => {
  const parsed = parseCodeowners(read(".github/CODEOWNERS"));
  if (!parsed.ok) throw new Error(`CODEOWNERS line ${parsed.line} cannot be read`);
  expect(isOwned(parsed.rules, path)).toBe(true);
});

// With a plain "bun test" one more test file in any folder, owned or not, could end the run with success.
// The report is what shows that the run came to its end.
const COMMAND = 'bun test ./test --reporter=junit --reporter-outfile="$RUNNER_TEMP/bun-test.xml"';
const { jobs } = Bun.YAML.parse(read(".github/workflows/test.yml")) as { jobs: Record<string, { steps: { run?: string }[] }> };
test("CI runs the tests in ./test by name and asks for a report", () => {
  const commands = Object.values(jobs).flatMap((job) => job.steps).flatMap((step) => (step.run ?? "").split(/\r?\n/));
  expect(commands.map((line) => line.trim()).filter((line) => /\bbun\s+test\b/.test(line))).toEqual([COMMAND]);
});

test("the step after the tests fails without a report", () => {
  const steps = jobs["bun-test"]!.steps;
  const at = steps.findIndex((step) => step.run?.trim() === COMMAND);
  const [tests, check] = [steps[at], steps[at + 1]];
  // No condition and no continue-on-error, so a failing test fails the job and the check always follows a green run.
  expect([tests, check].map((step) => Object.keys(step ?? {}))).toEqual([["name", "run"], ["name", "run"]]);
  const temp = mkdtempSync(join(tmpdir(), "bun-report-"));
  const exitCode = () => Bun.spawnSync([posixBash(), "-e", "-c", check!.run!], { env: { ...process.env, RUNNER_TEMP: temp.replaceAll("\\", "/") }, stdout: "ignore", stderr: "ignore" }).exitCode;
  try {
    expect(exitCode()).toBe(1);
    writeFileSync(join(temp, "bun-test.xml"), "");
    expect(exitCode()).toBe(1);
    writeFileSync(join(temp, "bun-test.xml"), "<testsuites/>");
    expect(exitCode()).toBe(0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// CI would skip such a file without a word.
test("no tracked test file lies outside ./test", () => {
  const git = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const tests = git.stdout.toString().split(String.fromCharCode(0)).filter((path) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(path));
  // Without git, or outside a clone, the list is empty and the check below would pass.
  expect(tests).toContain("test/publish-codeowners.test.ts");
  expect(tests.filter((path) => !path.startsWith("test/"))).toEqual([]);
});
