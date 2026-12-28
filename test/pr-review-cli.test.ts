// Tests for tools/pr-review/cli.ts: which commands it has, exit codes, the cwd-inside-repo refusal and
// control-character stripping. Each command has tests of its own (pr-review-premerge, -phase-a and
// -phase-b). Nothing here reads a secret, calls real GitHub, or runs the reviewer.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError, cwdHasAutoloadFile, exitCodeFor, isCwdInsideRepo, main, parseCliArgs, stripControlChars } from "../tools/pr-review/cli";
import { REPO_ROOT } from "../tools/pr-review/tool-state";
import { RefusalError } from "../tools/pr-review/types";

// A real, empty, existing directory: cwdHasAutoloadFile refuses (fail closed) on a cwd it cannot
// list, so the fictional path strings this file used before the R11-1 fix ("/neutral/scratch/dir",
// never created on disk) now read as unsafe rather than neutral. Removed in afterAll.
const NEUTRAL_DIR = mkdtempSync(join(tmpdir(), "pr-review-neutral-"));
afterAll(() => {
  rmSync(NEUTRAL_DIR, { recursive: true, force: true });
});
// A term list that does not exist, so premerge stops there, before it reads GitHub.
const NO_TERMS = join(NEUTRAL_DIR, "absent-terms.json");
const ARGV = ["premerge", "--pr", "7", "--repo", "owner/name", "--closes", "none", "--terms", NO_TERMS];

// Fails the test when a command gets as far as reading its input.
const unread = { isTTY: false, read: async (): Promise<string> => Promise.reject(new Error("must not read stdin")) };
const io = (cwd = NEUTRAL_DIR) => ({ cwd: () => cwd, stdin: unread });

async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const said = { out: [] as string[], err: [] as string[] };
  const log = spyOn(console, "log").mockImplementation((...args) => void said.out.push(args.join(" ")));
  const error = spyOn(console, "error").mockImplementation((...args) => void said.err.push(args.join(" ")));
  try {
    const code = await main(argv, io());
    return { code, out: said.out.join("\n"), err: said.err.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

// #146: hub.ts is the only process that reads an App key, so this file has no command that could.
describe("the commands", () => {
  test.each(["review", "snapshot"])("%s is no longer a command, whatever its flags", async (command) => {
    for (const flags of [["--pr", "1"], ["--pr", "1", "--app-id", "1", "--key-stdin", "--repo", "owner/name", "--config", NO_TERMS]]) {
      const { code, out, err } = await capture([command, ...flags]);
      expect([code, out]).toEqual([1, ""]);
      expect(err).toContain(`usage error: unknown command: ${command}`);
    }
  });

  test("help lists phase-a, phase-b and premerge, and no key-holding command", async () => {
    const { code, out } = await capture(["help"]);
    expect(code).toBe(0);
    expect(out.split("\n").map((line) => /cli\.ts (\S+)/.exec(line)?.[1])).toEqual(["premerge", "phase-a", "phase-b"]);
    for (const gone of ["--key-stdin", "--app-id", "op read"]) expect(out).not.toContain(gone);
    expect(parseCliArgs([])).toEqual({ command: "help" });
  });

  test("an unknown command is a usage error", () => expect(() => parseCliArgs(["no-such-command"])).toThrow(UsageError));

  // With a default, a forgotten --repo would check some other repository's pull request of that number.
  test("premerge needs --repo", () => {
    expect(() => parseCliArgs(ARGV.filter((arg) => arg !== "--repo" && arg !== "owner/name"))).toThrow("premerge needs --repo");
    expect(parseCliArgs(ARGV)).toMatchObject({ command: "premerge", repo: "owner/name" });
  });
});

describe("exitCodeFor()", () => {
  // A11.1: cli.ts previously mapped every rejection reaching import.meta.main to exit 1, which made
  // a deliberate refusal (a fork, a non-default branch, a cwd inside the repository) indistinguishable
  // from the tool crashing.
  test("a RefusalError exits 2, anything else exits 1", () => {
    expect(exitCodeFor(new RefusalError("x"))).toBe(2);
    expect(exitCodeFor(new Error("x"))).toBe(1);
    expect(exitCodeFor("not even an Error")).toBe(1);
  });
});

describe("stripControlChars()", () => {
  test("removes C0 controls and DEL but keeps tab, newline and carriage return", () => {
    // ESC-METHOD: every control character below is built from its code at run time rather than
    // typed as a \u escape, so this source file carries no raw control bytes.
    const nul = String.fromCharCode(0);
    const esc = String.fromCharCode(27);
    const del = String.fromCharCode(127);
    expect(stripControlChars("safe text")).toBe("safe text");
    expect(stripControlChars(`a${nul}b${esc}c${del}d`)).toBe("abcd");
    expect(stripControlChars("line1\tline2\nline3\r\n")).toBe("line1\tline2\nline3\r\n");
  });

  // R11-7: the first round's sanitizer covered only C0 and DEL. C1 (U+0080-U+009F, including
  // U+009B, an alternate CSI introducer some terminals still honour) and the bidi override/isolate
  // characters (U+202A-U+202E, U+2066-U+2069) reached printed output unchanged.
  test("removes the C1 control range and bidi override and isolate characters", () => {
    const csi = String.fromCharCode(0x9b);
    const nel = String.fromCharCode(0x85);
    const rlo = String.fromCharCode(0x202e);
    const lri = String.fromCharCode(0x2066);
    const input = `left${csi}mid${nel}dle${rlo}right${lri}end`;
    expect(stripControlChars(input)).toBe("leftmiddlerightend");
  });
});

describe("isCwdInsideRepo()", () => {
  // BUN-CWD: exact match, a real subdirectory, and the boundary case a bare prefix check would get
  // wrong (the same class of bug parseRepo's exact-segment check guards against in types.ts). These
  // four use synthetic, non-existent paths on purpose: realpathSync.native falls back to resolve()
  // when a path cannot be resolved, so the string-comparison behaviour is still exercised directly.
  test("the repository root itself counts as inside", () => {
    expect(isCwdInsideRepo("/repo", "/repo")).toBe(true);
  });

  test("a subdirectory of the repository counts as inside", () => {
    expect(isCwdInsideRepo(join("/repo", "tools", "pr-review"), "/repo")).toBe(true);
  });

  test("a sibling directory that merely shares the repository's name as a prefix is not inside", () => {
    expect(isCwdInsideRepo("/repo-other", "/repo")).toBe(false);
  });

  test("an unrelated directory is not inside", () => {
    expect(isCwdInsideRepo("/somewhere/else", "/repo")).toBe(false);
  });

  // R11-1: a cwd reached through a symlink (POSIX) or an NTFS junction (win32) pointing at the
  // repository root previously compared unequal to the root's own path string, even though it names
  // the same physical directory Bun would read bunfig.toml/.env from. realpathSync.native resolves
  // both sides before comparing, closing that gap.
  test("a symlink or junction pointing at the repository root resolves to the same directory", () => {
    const base = mkdtempSync(join(tmpdir(), "pr-review-realpath-"));
    const target = join(base, "target");
    mkdirSync(target);
    mkdirSync(join(target, "sub"));
    const link = join(base, "link");
    try {
      symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      rmSync(base, { recursive: true, force: true });
      throw new Error(`could not create a test symlink/junction (environment lacks the privilege?): ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      expect(isCwdInsideRepo(link, target)).toBe(true);
      expect(isCwdInsideRepo(join(link, "sub"), target)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("cwdHasAutoloadFile()", () => {
  // R11-1: Bun reads bunfig.toml and .env* only from the literal cwd (confirmed live), so a cwd
  // holding either is unsafe regardless of how it relates to REPO_ROOT -- a worktree's parent
  // clone, a subst drive, or any other alias the containment check does not name.
  function withTempDir(run: (dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-autoload-"));
    try {
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("an empty directory has no autoload file", () => {
    withTempDir((dir) => expect(cwdHasAutoloadFile(dir)).toBe(false));
  });

  test("a directory holding bunfig.toml is unsafe", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "bunfig.toml"), "");
      expect(cwdHasAutoloadFile(dir)).toBe(true);
    });
  });

  // Windows and macOS open a file under any letter case of its name, so the check ignores case.
  test.each([".env", ".env.local", ".env.production", ".ENV", ".Env.local", "Bunfig.toml", "BUNFIG.TOML"])("a directory holding %s is unsafe", (name) => {
    withTempDir((dir) => {
      writeFileSync(join(dir, name), "");
      expect(cwdHasAutoloadFile(dir)).toBe(true);
    });
  });

  test("a directory that cannot be listed is treated as unsafe, not as clean", () => {
    // Fail closed: a cwd already removed, or one this process cannot read, gives no evidence that
    // Bun would load nothing from it.
    const dir = join(tmpdir(), "pr-review-autoload-does-not-exist-" + Date.now());
    expect(cwdHasAutoloadFile(dir)).toBe(true);
  });
});

describe("main(): BUN-CWD", () => {
  test.each([REPO_ROOT, join(REPO_ROOT, "tools", "pr-review")])("premerge refuses from inside the repository, before the term list is read: %s", async (cwd) => {
    await expect(main(ARGV, io(cwd))).rejects.toBeInstanceOf(RefusalError);
  });

  test("proceeds past the cwd check from a neutral directory", async () => {
    // "Proceeds" means it reaches the term list, which then blocks it with a message of its own.
    const { code, err } = await capture(ARGV);
    expect(code).toBe(2);
    expect(err).toContain("premerge blocked: the term file");
  });
});

// R11-5: every test above injects a fake io, which proves the refusal LOGIC but nothing about
// whether production's real entry point (REAL_IO, bound to process.cwd) or the exitCodeFor wiring in
// import.meta.main's catch handler is actually connected. These five spawn the real cli.ts as a
// subprocess, no io injection, and read its real exit code. A run that gets past the cwd check stops at
// the missing term list, before any gh call.
const CLI_PATH = join(REPO_ROOT, "tools", "pr-review", "cli.ts");

function runCli(cwd: string): { exitCode: number; stderr: string } {
  const proc = Bun.spawnSync([process.execPath, CLI_PATH, ...ARGV], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  return { exitCode: proc.exitCode ?? -1, stderr: proc.stderr.toString() };
}

describe("cli.ts subprocess: BUN-CWD wiring (R11-5)", () => {
  test("a cwd inside the repository checkout exits 2", () => {
    const result = runCli(REPO_ROOT);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("working directory");
  });

  test("a neutral cwd holding bunfig.toml exits 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-subprocess-bunfig-"));
    try {
      writeFileSync(join(dir, "bunfig.toml"), "");
      const result = runCli(dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("working directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a neutral cwd holding .env.local exits 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-subprocess-env-"));
    try {
      writeFileSync(join(dir, ".env.local"), "");
      const result = runCli(dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("working directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cwd reached through a symlink or junction into the checkout exits 2", () => {
    const base = mkdtempSync(join(tmpdir(), "pr-review-subprocess-link-"));
    const link = join(base, "link");
    let linked = true;
    try {
      symlinkSync(REPO_ROOT, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      linked = false;
    }
    try {
      if (!linked) {
        throw new Error("could not create a test symlink/junction into the checkout (environment lacks the privilege?)");
      }
      const result = runCli(link);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("working directory");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a genuinely neutral cwd proceeds past the cwd check and stops at the missing term list", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-review-subprocess-neutral-"));
    try {
      const result = runCli(dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("premerge blocked: the term file");
      expect(result.stderr).not.toContain("working directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
