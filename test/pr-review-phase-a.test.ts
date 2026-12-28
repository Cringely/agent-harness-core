// Tests for tools/pr-review/phase-a.ts and the phase-a command (#146): the phase that reads pull
// request text and runs the model on a token that can only read. The command tests drive main() with
// the real GitHubClient over a fake fetch, so what they check about the token holds for the real path.

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError, main, parseCliArgs } from "../tools/pr-review/cli";
import { hubIdentity } from "../tools/pr-review/identity";
import { MAX_ARTIFACT_BYTES, MAX_ARTIFACT_REASON_CHARS, readArtifactFile, validateModelRunArtifact, type ModelRunArtifact } from "../tools/pr-review/model-run";
import { runModelPhase, writeArtifactFile, type ModelPhaseDeps } from "../tools/pr-review/phase-a";
import { CLAUDE_CLI_VERSION, ClaudeCliRunner, EXPECTED_TOOLS, REVIEWER_MODEL } from "../tools/pr-review/runner";
import { HIDDEN_FILES_NOTE, REPO_ROOT } from "../tools/pr-review/tool-state";
import { RefusalError, type PrSnapshot, type PromptPair, type RunnerResult } from "../tools/pr-review/types";
import {
  BASE,
  CLEAN_OUTPUT,
  HEAD,
  IDENTITY,
  OTHER,
  POLICY,
  TOKEN,
  TOOL,
  childInput,
  copiedReviewer,
  expectNoToken,
  fakeGitHub,
  json,
  snapshot,
  type Answer,
} from "./pr-review-phase-fixtures";
import { entry } from "./pr-review-policy-fixture";

const ROOT = mkdtempSync(join(tmpdir(), "pr-review-phase-a-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (): string => {
  const dir = join(ROOT, `d${++dirs}`);
  mkdirSync(dir);
  return dir;
};

const runner = {
  calls: 0,
  prompts: [] as PromptPair[],
  result: null as RunnerResult | null,
  async run(prompt: PromptPair): Promise<RunnerResult> {
    runner.calls++;
    runner.prompts.push(prompt);
    return runner.result ?? { ok: true, output: CLEAN_OUTPUT, model: REVIEWER_MODEL, tools: [...EXPECTED_TOOLS] };
  },
};
beforeEach(() => {
  runner.calls = 0;
  runner.prompts = [];
  runner.result = null;
});

interface Overrides extends Partial<Omit<ModelPhaseDeps, "source" | "runner" | "policy">> {
  snap?: Partial<PrSnapshot>;
  maxDiffBytes?: number;
  output?: unknown;
}

let snapshots = 0;
beforeEach(() => {
  snapshots = 0;
});

function deps({ snap = {}, maxDiffBytes = POLICY.maxDiffBytes, output, ...rest }: Overrides = {}): ModelPhaseDeps {
  if (output !== undefined) runner.result = { ok: true, output, model: REVIEWER_MODEL, tools: [...EXPECTED_TOOLS] };
  return {
    source: {
      async snapshot() {
        snapshots++;
        return snapshot(snap);
      },
    },
    runner,
    identity: IDENTITY,
    toolRevision: TOOL,
    toolDirty: false,
    policy: { ...POLICY, maxDiffBytes },
    checkCli: () => null,
    ...rest,
  };
}

const phase = (overrides: Overrides = {}): Promise<ModelRunArtifact> => runModelPhase(deps(overrides), { expectHead: HEAD });
const reasonOf = (artifact: ModelRunArtifact): string => {
  if (artifact.result.ok) throw new Error("the run was recorded as finished");
  return artifact.result.reason;
};

describe("runModelPhase()", () => {
  test("a clean run records the pinned model and tools, and what was reviewed by what", async () => {
    const artifact = await phase();
    expect(artifact).toEqual({
      version: 1,
      repo: "owner/example",
      pr: 5,
      headSha: HEAD,
      baseSha: BASE,
      toolRevision: TOOL,
      result: { ok: true, output: CLEAN_OUTPUT, model: REVIEWER_MODEL, tools: ["StructuredOutput"] },
    });
    expect(validateModelRunArtifact(JSON.parse(JSON.stringify(artifact))).ok).toBe(true);
    expect(runner.calls).toBe(1);
    expect(runner.prompts[0]!.userPrompt).toContain("diff --git a/a.ts b/a.ts");
  });

  test.each<[string, Overrides]>([
    ["tool-dirty", { toolDirty: true }],
    ["tool-dirty", { toolDirty: undefined as unknown as boolean }],
    ["cli-version", { checkCli: () => "mismatch" }],
    ["expect-head", { snap: { headSha: OTHER } }],
    ["wrong-repo", { snap: { repo: "owner/other" } }],
    ["wrong-repo", { snap: { repo: "Owner/Example" } }],
    ["wrong-repo", { snap: { number: null } }],
  ])("%s refuses before the model runs", async (code, overrides) => {
    const attempt = phase(overrides);
    await expect(attempt).rejects.toBeInstanceOf(RefusalError);
    await expect(attempt).rejects.toMatchObject({ code });
    expect(runner.calls).toBe(0);
  });

  test("a dirty checkout or a wrong CLI refuses before the pull request is read", async () => {
    await phase({ toolDirty: true }).catch(() => {});
    await phase({ checkCli: () => "mismatch" }).catch(() => {});
    expect(snapshots).toBe(0);
  });

  test("a refusal of the source passes through with its own code", async () => {
    const source = { snapshot: () => Promise.reject(new RefusalError("m", "project-standards")) };
    await expect(phase({ source } as any)).rejects.toMatchObject({ code: "project-standards" });
  });

  test.each<[string, Overrides]>([
    ["the diff over maxDiffBytes", { maxDiffBytes: 10 }],
    ["a diff over maxDiffBytes in bytes but not in characters", { maxDiffBytes: 10, snap: { diff: String.fromCharCode(0xe9).repeat(6) } }],
    ["an uncovered diff path", { snap: { uncoveredDiffPaths: ["a.ts"] } }],
    ["a null diff", { snap: { diff: null, uncoveredDiffPaths: ["a.ts"] } }],
  ])("%s records ok:false without running the model", async (_name, overrides) => {
    const artifact = await phase(overrides);
    expect(artifact.result.ok).toBe(false);
    expect(validateModelRunArtifact(artifact).ok).toBe(true);
    expect(runner.calls).toBe(0);
  });

  test("a diff of exactly maxDiffBytes is reviewed", async () => {
    expect((await phase({ maxDiffBytes: 10, snap: { diff: "x".repeat(10) } })).result.ok).toBe(true);
  });

  // Every fault at once, then one repaired at a time, so each step shows which check answers first.
  test("the checks run in a fixed order", async () => {
    runner.result = { ok: false, reason: "claude exited with code 1" };
    const faults: Overrides = {
      toolDirty: true,
      checkCli: () => "mismatch",
      maxDiffBytes: 10,
      snap: { headSha: OTHER, repo: "owner/other", diff: null, uncoveredDiffPaths: ["a.ts"] },
    };
    const outcome = () =>
      phase(faults).then(
        (artifact) => reasonOf(artifact),
        (error) => (error as RefusalError).code,
      );
    const repairs: Array<[expected: string, repair: () => void]> = [
      ["tool-dirty", () => (faults.toolDirty = false)],
      ["cli-version", () => (faults.checkCli = () => null)],
      ["expect-head", () => (faults.snap = { ...faults.snap, headSha: HEAD })],
      ["wrong-repo", () => (faults.snap = { ...faults.snap, repo: "owner/example" })],
      ["the pull request diff was unavailable, so no model review ran", () => (faults.snap = { ...faults.snap, diff: "x".repeat(11) })],
      ["the diff exceeds the review size cap, so no model review ran", () => (faults.maxDiffBytes = 11)],
      ["the diff does not show every changed file whole, so no model review ran", () => (faults.snap = { ...faults.snap, uncoveredDiffPaths: [] })],
      ["claude exited with code 1", () => {}],
    ];
    for (const [expected, repair] of repairs) {
      expect(await outcome()).toBe(expected);
      repair();
    }
    expect(runner.calls).toBe(1);
  });

  test("a failed run records its reason and not its diagnostic", async () => {
    runner.result = { ok: false, reason: "claude exited with code 1", diagnostic: "stderr text" };
    const artifact = await phase();
    expect(artifact.result).toEqual({ ok: false, reason: "claude exited with code 1" });
  });

  test("a long reason is cut to what the reader accepts", async () => {
    runner.result = { ok: false, reason: "x".repeat(MAX_ARTIFACT_REASON_CHARS + 1) };
    const artifact = await phase();
    expect(reasonOf(artifact)).toBe("x".repeat(500));
    expect(validateModelRunArtifact(artifact).ok).toBe(true);
  });

  test.each<[string, unknown]>([
    ["a value", { summary: "mail fixture@example.test", findings: [], observed_instructions: [] }],
    ["a nested value", { summary: "s", findings: [{ detail: ["by Fixture Person"] }] }],
    ["a key", { summary: "s", "fixture@example.test": 1 }],
    ["a nested key", { findings: [{ fixtureuser: null }] }],
    ["the hostname", { summary: "on fixturehost" }],
  ])("an identity hit in %s withholds the output, and the artifact carries no term", async (_name, output) => {
    const artifact = await phase({ output });
    expect(reasonOf(artifact)).toBe("the model output carried an identifying string, so it was withheld");
    for (const term of ["fixture@example.test", "Fixture Person", "fixtureuser", "fixturehost"]) expect(JSON.stringify(artifact)).not.toContain(term);
  });

  // The room left is found from the size of the artifact with an empty output of the same shape.
  test("output that would not fit the artifact is recorded as a failed run, never cut", async () => {
    const output = (first: string, second: string) => ({ summary: first, more: second });
    const room = MAX_ARTIFACT_BYTES - Buffer.byteLength(JSON.stringify(await phase({ output: output("", "") })), "utf8");
    const half = "x".repeat(room / 2);
    const rest = "x".repeat(room - half.length);
    const fits = await phase({ output: output(half, rest) });
    expect(fits.result.ok).toBe(true);
    const path = join(freshDir(), "model-run.json");
    writeArtifactFile(path, fits);
    expect(statSync(path).size).toBe(MAX_ARTIFACT_BYTES);
    expect(readArtifactFile(path)).toEqual(fits);
    expect(reasonOf(await phase({ output: output(half, `${rest}x`) }))).toBe("the model output was too large to hand over, so it was dropped");
    // The cap counts bytes, and this character takes two.
    expect((await phase({ output: output(half, String.fromCharCode(0xe9).repeat(rest.length)) })).result.ok).toBe(false);
  });
});

describe("writeArtifactFile()", () => {
  test("a write that fails half way leaves no file behind", async () => {
    const path = join(freshDir(), "model-run.json");
    const artifact = await phase();
    expect(() =>
      writeArtifactFile(path, artifact, (fd, text) => {
        writeFileSync(fd, text.slice(0, 40));
        throw new Error("ENOSPC");
      }),
    ).toThrow("could not be written");
    expect(existsSync(path)).toBe(false);
  });

  test("never replaces a file, and leaves the one it found alone", async () => {
    const path = join(freshDir(), "model-run.json");
    writeFileSync(path, "earlier");
    const artifact = await phase();
    expect(() => writeArtifactFile(path, artifact)).toThrow(RefusalError);
    expect(readFileSync(path, "utf8")).toBe("earlier");
  });

  // Whatever part of the text reached the disk before a crash, only the whole of it parses.
  test("no shorter part of the text is an artifact", async () => {
    const path = join(freshDir(), "model-run.json");
    writeArtifactFile(path, await phase());
    const text = readFileSync(path, "utf8");
    for (let length = 0; length < text.length; length++) expect(() => JSON.parse(text.slice(0, length))).toThrow();
  });
});

const ABS_OUT = join(ROOT, "unused.json");
const PHASE_ARGS = ["phase-a", "--repo", "owner/example", "--pr", "5", "--expect-head", HEAD];

describe("parseCliArgs(): phase-a", () => {
  test("parses", () => {
    expect(parseCliArgs([...PHASE_ARGS, "--out", ABS_OUT])).toEqual({ command: "phase-a", repo: "owner/example", pr: 5, expectHead: HEAD, outPath: ABS_OUT });
  });

  test.each<[string, string[]]>([
    ["no --out", PHASE_ARGS],
    ["a relative --out", [...PHASE_ARGS, "--out", "model-run.json"]],
    ["no --repo", ["phase-a", "--pr", "5", "--expect-head", HEAD, "--out", ABS_OUT]],
    ["a --repo that is not owner/name", ["phase-a", "--repo", "owner", "--pr", "5", "--expect-head", HEAD, "--out", ABS_OUT]],
    ["no --pr", ["phase-a", "--repo", "owner/example", "--expect-head", HEAD, "--out", ABS_OUT]],
    ["pull request 0", ["phase-a", "--repo", "owner/example", "--pr", "0", "--expect-head", HEAD, "--out", ABS_OUT]],
    ["no --expect-head", ["phase-a", "--repo", "owner/example", "--pr", "5", "--out", ABS_OUT]],
    ["a short --expect-head", ["phase-a", "--repo", "owner/example", "--pr", "5", "--expect-head", "abc", "--out", ABS_OUT]],
    ["a flag that would hold a token", [...PHASE_ARGS, "--out", ABS_OUT, "--token", TOKEN]],
    ["a flag that would post", [...PHASE_ARGS, "--out", ABS_OUT, "--post"]],
  ])("%s is a usage error", (_name, argv) => expect(() => parseCliArgs(argv)).toThrow(UsageError));
});

type CliIo = NonNullable<Parameters<typeof main>[1]>;

describe("the phase-a command", () => {
  let out: string;
  let stdout: string[];
  let stderr: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(() => {
    out = join(freshDir(), "model-run.json");
    stdout = [];
    stderr = [];
    spies = [
      spyOn(console, "log").mockImplementation((...args: unknown[]) => void stdout.push(args.join(" "))),
      spyOn(console, "error").mockImplementation((...args: unknown[]) => void stderr.push(args.join(" "))),
    ];
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  function io(github: ReturnType<typeof fakeGitHub>, overrides: Partial<CliIo> = {}): CliIo {
    const cwd = freshDir();
    return {
      cwd: () => cwd,
      exit: (code) => {
        throw new Error(`exited with ${code}`);
      },
      stdin: { isTTY: false, read: async () => JSON.stringify(childInput()) },
      fetchImpl: github.impl,
      buildRunner: () => runner,
      hubIdentity: (declared) => ({ ok: true, declared: true, accountEmail: true, decl: { ...IDENTITY, ...declared, emails: [...declared.emails, "account@example.test"] } }),
      toolState: () => ({ revision: TOOL, dirty: false }),
      checkCli: () => null,
      ...overrides,
    };
  }

  const start = (over: CliIo, args: string[] = [...PHASE_ARGS, "--out", out]) => main(args, over);
  test("writes an artifact the reader accepts, and prints one status line", async () => {
    const github = fakeGitHub();
    expect(await start(io(github))).toBe(0);
    expect(stdout).toEqual(['{"status":"artifact"}']);
    expect(stderr).toEqual([]);
    const artifact = readArtifactFile(out);
    expect(artifact).toEqual({
      version: 1,
      repo: "owner/example",
      pr: 5,
      headSha: HEAD,
      baseSha: BASE,
      toolRevision: TOOL,
      result: { ok: true, output: CLEAN_OUTPUT, model: REVIEWER_MODEL, tools: ["StructuredOutput"] },
    });
  });

  test("the model is held to this checkout's harness standards", async () => {
    await start(io(fakeGitHub()));
    expect(runner.prompts[0]!.userPrompt).toContain(readFileSync(join(REPO_ROOT, "core/claude/rules/fix-quality.md"), "utf8"));
  });

  test("the identity handed over is what the output is checked against", async () => {
    runner.result = { ok: true, output: { summary: "from account@example.test" }, model: REVIEWER_MODEL, tools: [...EXPECTED_TOOLS] };
    expect(await start(io(fakeGitHub()))).toBe(0);
    expect(readArtifactFile(out).result.ok).toBe(false);
  });

  test.each([
    ["a declared name", "Fixture Person"],
    ["a declared email", "fixture@example.test"],
    ["the workstation username", "fixtureuser"],
    ["the machine hostname", "fixturehost"],
    ["the account email", "account@example.test"],
  ])("%s in the model's output is withheld from the file", async (_name, term) => {
    // The real identity, with only this machine's own facts chosen.
    const home = freshDir();
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "account@example.test" } }));
    const identity = (declared: { names: string[]; emails: string[] }) => hubIdentity(declared, { home, username: "fixtureuser", host: "fixturehost" });
    const stdin = { isTTY: false, read: async () => JSON.stringify(childInput({ identity: { names: ["Fixture Person"], emails: ["fixture@example.test"] } })) };
    runner.result = { ok: true, output: { ...CLEAN_OUTPUT, summary: `written by ${term} here` }, model: REVIEWER_MODEL, tools: [...EXPECTED_TOOLS] };
    expect(await start(io(fakeGitHub(), { stdin, hubIdentity: identity }))).toBe(0);
    expect(reasonOf(readArtifactFile(out))).toBe("the model output carried an identifying string, so it was withheld");
    expect([readFileSync(out, "utf8"), ...stdout, ...stderr].join("\n")).not.toContain(term);
  });

  // The policy comes from the input, so the operator's lower cap binds here.
  test("the entry's maxDiffBytes binds", async () => {
    const stdin = { isTTY: false, read: async () => JSON.stringify(childInput({ entry: entry({ maxDiffBytes: 10 }) })) };
    expect(await start(io(fakeGitHub(), { stdin }))).toBe(0);
    expect([readArtifactFile(out).result.ok, runner.calls]).toEqual([false, 0]);
  });

  test("the token goes to GitHub in the Authorization header alone, and every request only reads", async () => {
    const github = fakeGitHub();
    const env = JSON.stringify(process.env);
    expect(await start(io(github))).toBe(0);
    expect(github.requests.length).toBeGreaterThan(5);
    for (const { method, url, body, headers } of github.requests) {
      expect([method, body]).toEqual(["GET", undefined]);
      expect(url.startsWith("https://api.github.com/repos/owner/example")).toBe(true);
      expectNoToken(url);
      expect([...headers].filter(([, value]) => value.includes(TOKEN)).map(([name]) => name)).toEqual(["authorization"]);
    }
    expect(JSON.stringify(process.env)).toBe(env);
    expectNoToken(env);
    for (const value of Object.values(globalThis)) if (typeof value === "string") expectNoToken(value);
    expectNoToken(readFileSync(out, "utf8"));
    expectNoToken([...stdout, ...stderr].join("\n"));
  });

  // The real runner, so the environment, arguments and input are what a real claude would be handed.
  test("the claude child never sees the token, by argument, environment, input or file", async () => {
    const dir = freshDir();
    const seenFile = join(dir, "seen.json");
    const fake = join(dir, "fake-claude.ts");
    writeFileSync(
      fake,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        "const stdin = await new Response(Bun.stdin.stream()).text();",
        'const system = readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8");',
        `writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ argv: process.argv, env: process.env, stdin, system }));`,
        `const model = ${JSON.stringify(REVIEWER_MODEL)};`,
        'console.log(JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [], plugins: [], output_style: "default", cwd: process.cwd(), model }));',
        'console.log(JSON.stringify({ type: "assistant", message: { model, content: [] } }));',
        'console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { summary: "s", findings: [], observed_instructions: [] } }));',
      ].join("\n"),
    );
    // A variable the operator's session might hold, to show the child's environment is a list and not a copy.
    const saved = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "fixture-session-value";
    try {
      const buildRunner = () => new ClaudeCliRunner({ command: [process.execPath, fake] });
      expect(await start(io(fakeGitHub(), { buildRunner }))).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = saved;
    }
    expect(readArtifactFile(out).result.ok).toBe(true);
    const seen = readFileSync(seenFile, "utf8");
    expect(JSON.parse(seen).stdin).toContain("BEGIN UNTRUSTED PULL REQUEST DATA");
    expectNoToken(seen);
    expect(Object.keys(JSON.parse(seen).env)).not.toContain("GH_TOKEN");
  }, 20_000);

  const refusals: Array<[code: string, name: string, overrides: () => Partial<CliIo>, args?: () => string[]]> = [
    ["working-directory", "a working directory in the checkout", () => ({ cwd: () => join(REPO_ROOT, "tools") })],
    [
      "working-directory",
      "a working directory with a bunfig.toml",
      () => {
        const dir = freshDir();
        writeFileSync(join(dir, "bunfig.toml"), "");
        return { cwd: () => dir };
      },
    ],
    ["out-path", "an --out that exists", () => (writeFileSync(out, "earlier"), {})],
    ["out-path", "an --out in a missing directory", () => ({}), () => [...PHASE_ARGS, "--out", join(ROOT, "missing", "model-run.json")]],
    ["out-path", "an --out in this checkout", () => ({}), () => [...PHASE_ARGS, "--out", join(REPO_ROOT, "tools", "model-run.json")]],
    [
      "out-path",
      "an --out below any other checkout",
      () => ({}),
      () => {
        const dir = freshDir();
        mkdirSync(join(dir, ".git"));
        mkdirSync(join(dir, "runs"));
        return [...PHASE_ARGS, "--out", join(dir, "runs", "model-run.json")];
      },
    ],
    ["child-input", "a console stdin", () => ({ stdin: { isTTY: true, read: async () => JSON.stringify(childInput()) } })],
    ["child-input", "an invalid input", () => ({ stdin: { isTTY: false, read: async () => JSON.stringify(childInput({ extra: 1 })) } })],
    ["identity", "an identity that cannot be built", () => ({ hubIdentity: () => ({ ok: false, reason: "no" }) })],
    ["identity", "no account email to scan for", () => ({ hubIdentity: () => ({ ok: true, declared: true, accountEmail: false, decl: IDENTITY }) })],
    ["tool-dirty", "a dirty checkout", () => ({ toolState: () => ({ revision: TOOL, dirty: true }) })],
    ["cli-version", "another claude release", () => ({ checkCli: () => "the claude CLI is not the pinned version" })],
  ];
  test.each(refusals)("%s: %s refuses before any request", async (code, _name, overrides, args) => {
    const github = fakeGitHub();
    const over = io(github, overrides());
    expect(await start(over, args?.())).toBe(2);
    expect(stdout).toEqual([JSON.stringify({ status: "refused", code })]);
    if (code === "tool-dirty") expect(stderr[0]).toContain(HIDDEN_FILES_NOTE);
    expect([github.requests.length, runner.calls]).toEqual([0, 0]);
    expectNoToken(stderr.join("\n"));
  });

  test("an --out that exists keeps its content", async () => {
    writeFileSync(out, "earlier");
    await start(io(fakeGitHub()));
    expect(readFileSync(out, "utf8")).toBe("earlier");
  });

  test.each(["working-directory", "out-path"])("%s refuses before stdin is read", async (code) => {
    let reads = 0;
    const stdin = { isTTY: false, read: async () => (reads++, JSON.stringify(childInput())) };
    if (code === "out-path") writeFileSync(out, "earlier");
    await start(io(fakeGitHub(), { stdin, ...(code === "working-directory" ? { cwd: () => REPO_ROOT } : {}) }));
    expect([stdout, reads]).toEqual([[JSON.stringify({ status: "refused", code })], 0]);
  });

  // Set to anything, it would have Bun print the token of every request.
  test.each(["phase-a", "phase-b"])("%s refuses under BUN_CONFIG_VERBOSE_FETCH, before stdin is read", async (command) => {
    let reads = 0;
    const stdin = { isTTY: false, read: async () => (reads++, JSON.stringify(childInput())) };
    const github = fakeGitHub();
    process.env.BUN_CONFIG_VERBOSE_FETCH = "false";
    try {
      expect(await start(io(github, { stdin }), [command, ...PHASE_ARGS.slice(1), command === "phase-a" ? "--out" : "--artifact", out])).toBe(2);
    } finally {
      delete process.env.BUN_CONFIG_VERBOSE_FETCH;
    }
    expect([stdout.length, JSON.parse(stdout[0]!).code, reads, github.requests.length]).toEqual([1, "verbose-fetch", 0, 0]);
  });

  test("an --out whose directory is a link refuses", async () => {
    const link = join(ROOT, `link${++dirs}`);
    symlinkSync(freshDir(), link, process.platform === "win32" ? "junction" : "dir");
    expect(await start(io(fakeGitHub()), [...PHASE_ARGS, "--out", join(link, "model-run.json")])).toBe(2);
    expect(stdout).toEqual(['{"status":"refused","code":"out-path"}']);
  });

  test("a file put at --out while the model ran refuses and is left alone", async () => {
    const buildRunner = () => ({
      run: async (prompt: PromptPair) => {
        writeFileSync(out, "planted");
        return runner.run(prompt);
      },
    });
    expect(await start(io(fakeGitHub(), { buildRunner }))).toBe(2);
    expect(stdout).toEqual(['{"status":"refused","code":"out-path"}']);
    expect(readFileSync(out, "utf8")).toBe("planted");
  });

  test("a head other than the expected one refuses before the model runs", async () => {
    const args = ["phase-a", "--repo", "owner/example", "--pr", "5", "--expect-head", OTHER, "--out", out];
    expect(await start(io(fakeGitHub()), args)).toBe(2);
    expect(stdout).toEqual(['{"status":"refused","code":"expect-head"}']);
    expect([runner.calls, existsSync(out)]).toEqual([0, false]);
  });

  test.each<[string, string, Answer]>([
    ["project-standards", "a missing project standard", (path) => (path === "/contents/CONTRIBUTING.md" ? json({}, 404) : undefined)],
    ["project-standards", "a blank project standard", (path) => (path === "/contents/CONTRIBUTING.md" ? new Response(" \n") : undefined)],
    ["issue-forbidden", "a linked issue that answers 403", (path) => (path === "/issues/9" ? json({}, 403) : undefined)],
    ["issue-forbidden", "issue comments that answer 404", (path) => (path === "/issues/9/comments" ? json({}, 404) : undefined)],
    ["refused", "a fork", (path) => (path === "" ? json({ id: 2, private: false, default_branch: "main" }) : undefined)],
  ])("%s: %s refuses before the model runs, and leaves no file", async (code, _name, answer) => {
    expect(await start(io(fakeGitHub(answer)))).toBe(2);
    expect(stdout).toEqual([JSON.stringify({ status: "refused", code })]);
    expect([runner.calls, existsSync(out)]).toEqual([0, false]);
  });

  test("an entry for another repository refuses with wrong-repo", async () => {
    const stdin = { isTTY: false, read: async () => JSON.stringify(childInput({ entry: entry({ repo: "owner/other" }) })) };
    expect(await start(io(fakeGitHub(), { stdin }))).toBe(2);
    expect([stdout, runner.calls]).toEqual([['{"status":"refused","code":"wrong-repo"}'], 0]);
  });

  test("a failed GitHub read prints no status, exits 1 and leaves no file", async () => {
    expect(await start(io(fakeGitHub((path) => (path === "/pulls/5" ? json({ message: "upstream is down" }, 502) : undefined))))).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(["error: GitHub GET /repos/owner/example/pulls/5 returned 502: upstream is down"]);
    expect(existsSync(out)).toBe(false);
  });

  test("a failed read of the diff is such an error, and a diff GitHub will not render is a file with no review", async () => {
    const diffAnswers = (status: number) => fakeGitHub((path) => (path.startsWith("/compare/") ? json({ message: "no diff" }, status) : undefined));
    expect(await start(io(diffAnswers(502)))).toBe(1);
    expect([stdout, existsSync(out)]).toEqual([[], false]);
    expect(await start(io(diffAnswers(406)))).toBe(0);
    expect([readArtifactFile(out).result.ok, runner.calls]).toEqual([false, 0]);
  });

  // GitHubClient cuts a response message to 200 characters, so an echoed token may arrive cut short.
  test.each([
    ["whole", `no access for ${TOKEN}`],
    ["cut short", `${"x".repeat(190)}${TOKEN}`],
  ])("an error that repeats the token %s is withheld", async (_name, message) => {
    expect(await start(io(fakeGitHub(() => json({ message }, 401))))).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toHaveLength(1);
    expectNoToken(stderr[0]!);
    expect(stderr[0]).toContain("withheld");
  });

  test("a refusal that repeats the token is withheld too", async () => {
    const checkCli = () => `bad ${TOKEN}`;
    expect(await start(io(fakeGitHub(), { checkCli }))).toBe(2);
    expectNoToken(stderr.join("\n"));
  });

  test("an unexpected error prints its message and no stack", async () => {
    const buildRunner = () => ({ run: () => Promise.reject(new TypeError("broken")) });
    expect(await start(io(fakeGitHub(), { buildRunner }))).toBe(1);
    expect([stdout, stderr, existsSync(out)]).toEqual([[], ["error: broken"], false]);
  });

  // The entry point itself: a real process, a real pipe. It stops at the input, so nothing is called.
  test("the real process refuses a bad input with the status line and exit 2", () => {
    const cwd = freshDir();
    const args = [process.execPath, join(REPO_ROOT, "tools", "pr-review", "cli.ts"), ...PHASE_ARGS, "--out", out];
    const proc = Bun.spawnSync(args, { cwd, stdin: Buffer.from(JSON.stringify(childInput({ extra: 1 }))), stdout: "pipe", stderr: "pipe" });
    expect([proc.exitCode, proc.stdout.toString().trim()]).toEqual([2, '{"status":"refused","code":"child-input"}']);
    expectNoToken(proc.stderr.toString());
    expect(readdirSync(cwd)).toEqual([]);
  });

  // No seam at all, because a test that replaces a check cannot see the real one go missing. In each case
  // one thing is wrong and the check that looks for it has to refuse.
  test.each<[string, string, { email?: string; untracked?: boolean; version?: string }]>([
    ["identity", "no account email", { email: "" }],
    ["tool-dirty", "uncommitted changes", { untracked: true }],
    ["cli-version", "not the pinned version", { version: "0.0.1" }],
  ])("the real process makes its own %s check", (code, message, { email = "account@example.test", untracked = false, version = CLAUDE_CLI_VERSION }) => {
    const { checkout, launch } = copiedReviewer(freshDir, { email, version });
    if (untracked) writeFileSync(join(checkout, "new.txt"), "fixture");
    const proc = launch([...PHASE_ARGS, "--out", out], JSON.stringify(childInput()));
    expect([proc.exitCode, proc.stdout.toString().trim()]).toEqual([2, JSON.stringify({ status: "refused", code })]);
    expect(proc.stderr.toString()).toContain(message);
  }, 30_000);
});
