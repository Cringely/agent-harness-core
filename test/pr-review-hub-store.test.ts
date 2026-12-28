// Tests for tools/pr-review/hub-store.ts (#146): the hub's record of refused heads and of each
// repository's model runs per UTC day. A store that cannot be trusted refuses, because reading it as
// empty would reset the daily cap and rerun the model on heads already refused.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_FILE, STORE_FILE, initStore, openStore, type HubStore } from "../tools/pr-review/hub-store";
import { RefusalError, type DeterministicRefusalCode } from "../tools/pr-review/types";

const TMP = mkdtempSync(join(tmpdir(), "pr-review-hub-store-"));
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(TMP, "state-"));
});

const REPO = "owner/example";
const HEAD = "a".repeat(40);
const DAY = "2026-11-13";
const at = (iso: string) => () => new Date(iso);
const NOON = at(`${DAY}T12:00:00Z`);

const storePath = () => join(dir, STORE_FILE);
const lockPath = () => join(dir, LOCK_FILE);
const onDisk = () => JSON.parse(readFileSync(storePath(), "utf8"));
const writeStore = (value: unknown) => writeFileSync(storePath(), JSON.stringify(value));
const holding = (part: object) => ({ version: 1, refusals: {}, runs: {}, ...part });

// Opens the store for one step and closes it again, as each hub run does.
function withStore<T>(use: (store: HubStore) => T, now = NOON): T {
  const store = openStore(dir, now);
  try {
    return use(store);
  } finally {
    store.close();
  }
}

function refusalOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RefusalError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("initStore()", () => {
  test("creates an empty store and leaves no lock or temp file", () => {
    initStore(dir);
    expect(readdirSync(dir)).toEqual([STORE_FILE]);
    expect(onDisk()).toEqual({ version: 1, refusals: {}, runs: {} });
  });

  test("refuses over an existing store and keeps its counts", () => {
    initStore(dir);
    withStore((s) => s.reserveModelRun(REPO, 5));
    expect(() => initStore(dir)).toThrow(RefusalError);
    expect(withStore((s) => s.runsToday(REPO))).toBe(1);
  });

  test("refuses while a hub run holds the lock, and leaves that lock in place", () => {
    writeFileSync(lockPath(), "");
    expect(() => initStore(dir)).toThrow(RefusalError);
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
  });
});

describe("where the store may live", () => {
  test.each([["initStore", initStore], ["openStore", openStore]] as const)("%s refuses a directory inside a git checkout", (_name, use) => {
    const inner = join(dir, "inner");
    mkdirSync(inner);
    initStore(inner);
    if (use === initStore) rmSync(join(inner, STORE_FILE));
    mkdirSync(join(dir, ".git"));
    expect(refusalOf(() => use(inner))).toContain("checkout");
    expect(existsSync(join(inner, LOCK_FILE))).toBe(false);
  });

  test.each([["initStore", initStore], ["openStore", openStore]] as const)("%s refuses a relative, missing or linked directory", (_name, use) => {
    const target = join(dir, "target");
    mkdirSync(target);
    if (use === openStore) initStore(target);
    const link = join(dir, "link");
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    for (const path of ["state", join(dir, "missing"), link]) expect(() => use(path)).toThrow(RefusalError);
  });

  // Linked to a directory by a junction on Windows, where a file link needs a privilege.
  test("a store that is a symbolic link refuses, for openStore and initStore alike", () => {
    const real = join(dir, "elsewhere");
    if (process.platform === "win32") mkdirSync(real);
    else writeFileSync(real, JSON.stringify(holding({})));
    symlinkSync(real, storePath(), process.platform === "win32" ? "junction" : "file");
    expect(refusalOf(() => openStore(dir))).toContain("symbolic link");
    expect(() => initStore(dir)).toThrow(RefusalError);
    expect(existsSync(lockPath())).toBe(false);
  });
});

describe("the lock", () => {
  test("a second openStore while the first holds the lock refuses, and close() frees it", () => {
    initStore(dir);
    const first = openStore(dir);
    expect(() => openStore(dir)).toThrow(RefusalError);
    first.close();
    openStore(dir).close();
  });

  test("a lock left by a crash keeps refusing until it is deleted by hand", () => {
    initStore(dir);
    writeFileSync(lockPath(), "");
    for (let i = 0; i < 2; i++) expect(() => openStore(dir)).toThrow(RefusalError);
    expect(existsSync(lockPath())).toBe(true);
    rmSync(lockPath());
    openStore(dir).close();
  });

  test("a store that fails to open leaves no lock behind", () => {
    expect(() => openStore(dir)).toThrow(RefusalError);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("every use after close() refuses and changes nothing", () => {
    initStore(dir);
    const store = openStore(dir, NOON);
    store.close();
    const before = readFileSync(storePath(), "utf8");
    expect(() => store.reserveModelRun(REPO, 5)).toThrow(RefusalError);
    expect(() => store.recordRefusal(REPO, HEAD, "identity-hit")).toThrow(RefusalError);
    expect(() => store.clearRefusal(REPO, HEAD)).toThrow(RefusalError);
    expect(() => store.hasRefusal(REPO, HEAD)).toThrow(RefusalError);
    expect(() => store.runsToday(REPO)).toThrow(RefusalError);
    expect(readFileSync(storePath(), "utf8")).toBe(before);
  });

  test("a second close() does not free a lock a later run holds", () => {
    initStore(dir);
    const first = openStore(dir);
    first.close();
    const second = openStore(dir);
    first.close();
    expect(() => openStore(dir)).toThrow(RefusalError);
    second.close();
  });
});

describe("the daily count", () => {
  test("reserveModelRun counts up to the cap, then refuses", () => {
    initStore(dir);
    const s = openStore(dir);
    expect([s.reserveModelRun(REPO, 2), s.reserveModelRun(REPO, 2), s.reserveModelRun(REPO, 2)]).toEqual([true, true, false]);
    expect(s.runsToday(REPO)).toBe(2);
    s.close();
  });

  test("a reservation is on disk before it is granted, so a crash right after it still counts", () => {
    initStore(dir);
    const store = openStore(dir, NOON);
    expect(store.reserveModelRun(REPO, 5)).toBe(true);
    expect(onDisk()).toEqual(holding({ runs: { [REPO]: { [DAY]: 1 } } }));
    store.close();
  });

  test("counts are per UTC day", () => {
    initStore(dir);
    withStore((s) => s.reserveModelRun(REPO, 1), at("2026-11-13T23:59:59Z"));
    expect(withStore((s) => s.runsToday(REPO), at("2026-11-13T23:59:59Z"))).toBe(1);
    withStore((s) => {
      expect(s.runsToday(REPO)).toBe(0);
      expect(s.reserveModelRun(REPO, 1)).toBe(true);
    }, at("2026-11-14T00:00:01Z"));
  });

  test("a run open across midnight counts on the new day", () => {
    initStore(dir);
    let time = "2026-11-13T23:59:59Z";
    withStore((s) => {
      expect(s.reserveModelRun(REPO, 1)).toBe(true);
      time = "2026-11-14T00:00:01Z";
      expect(s.reserveModelRun(REPO, 1)).toBe(true);
    }, () => new Date(time));
  });

  test("each repository has its own count", () => {
    initStore(dir);
    withStore((s) => {
      s.reserveModelRun(REPO, 1);
      expect(s.reserveModelRun("owner/name", 1)).toBe(true);
    });
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY, 1.5])("a cap of %p refuses", (cap) => {
    initStore(dir);
    withStore((s) => {
      expect(() => s.reserveModelRun(REPO, cap)).toThrow(RefusalError);
      expect(s.runsToday(REPO)).toBe(0);
    });
  });
});

describe("refusals", () => {
  test("a recorded refusal survives reopen, and clearRefusal removes it", () => {
    initStore(dir);
    withStore((s) => s.recordRefusal(REPO, HEAD, "identity-hit"));
    expect(onDisk().refusals).toEqual({ [`${REPO}@${HEAD}`]: "identity-hit" });
    expect(withStore((s) => s.hasRefusal(REPO, HEAD))).toBe(true);
    expect(withStore((s) => s.clearRefusal(REPO, HEAD))).toBe(true);
    withStore((s) => {
      expect(s.hasRefusal(REPO, HEAD)).toBe(false);
      expect(s.clearRefusal(REPO, HEAD)).toBe(false);
    });
  });

  test("a refusal covers its own head and repository only", () => {
    initStore(dir);
    withStore((s) => {
      s.recordRefusal(REPO, HEAD, "public-scan-hit");
      expect(s.hasRefusal(REPO, "b".repeat(40))).toBe(false);
      expect(s.hasRefusal("owner/name", HEAD)).toBe(false);
    });
  });

  test("an unknown code refuses and is not recorded", () => {
    initStore(dir);
    withStore((s) => {
      expect(() => s.recordRefusal(REPO, HEAD, "constructor" as DeterministicRefusalCode)).toThrow(RefusalError);
      expect(s.hasRefusal(REPO, HEAD)).toBe(false);
    });
  });
});

// One lost entry is a fresh cap for a repository, or a model run on a head already refused, and
// nothing else would show it.
describe("what a write leaves alone", () => {
  const TWIN = "owner/example-2";
  const SECOND_HEAD = "b".repeat(40);
  const full = () => ({
    version: 1,
    refusals: {
      [`${REPO}@${HEAD}`]: "identity-hit",
      [`${REPO}@${SECOND_HEAD}`]: "public-scan-hit",
      [`${TWIN}@${HEAD}`]: "provenance-form",
    } as Record<string, string>,
    runs: { [REPO]: { "2026-11-12": 7, [DAY]: 3 }, [TWIN]: { "2026-11-12": 1, [DAY]: 5 } } as Record<string, Record<string, number>>,
  });
  type Full = ReturnType<typeof full>;

  test.each<[string, (store: HubStore) => unknown, (expected: Full) => void]>([
    ["counting a run", (s) => s.reserveModelRun(REPO, 9), (e) => (e.runs[REPO]![DAY] = 4)],
    ["counting a repository's first run", (s) => s.reserveModelRun("owner/new", 9), (e) => (e.runs["owner/new"] = { [DAY]: 1 })],
    ["refusing a run at the cap", (s) => s.reserveModelRun(TWIN, 5), () => {}],
    ["recording a refusal", (s) => s.recordRefusal(TWIN, SECOND_HEAD, "identity-hit"), (e) => (e.refusals[`${TWIN}@${SECOND_HEAD}`] = "identity-hit")],
    ["recording another code for a head", (s) => s.recordRefusal(REPO, HEAD, "provenance-form"), (e) => (e.refusals[`${REPO}@${HEAD}`] = "provenance-form")],
    ["clearing a refusal", (s) => s.clearRefusal(REPO, HEAD), (e) => delete e.refusals[`${REPO}@${HEAD}`]],
    ["clearing one that is not there", (s) => s.clearRefusal("owner/new", HEAD), () => {}],
  ])("%s changes its own entry and keeps every other refusal and count", (_name, act, change) => {
    writeStore(full());
    withStore((s) => act(s));
    const expected = full();
    change(expected);
    expect(onDisk()).toEqual(expected);
  });

  test("several writes through one open store all stay", () => {
    writeStore(full());
    withStore((s) => {
      s.recordRefusal("owner/new", HEAD, "identity-hit");
      s.reserveModelRun("owner/new", 9);
      s.reserveModelRun(REPO, 9);
      s.clearRefusal(TWIN, HEAD);
      s.reserveModelRun("owner/new", 9);
    });
    const expected = full();
    expected.refusals[`owner/new@${HEAD}`] = "identity-hit";
    delete expected.refusals[`${TWIN}@${HEAD}`];
    expected.runs["owner/new"] = { [DAY]: 2 };
    expected.runs[REPO]![DAY] = 4;
    expect(onDisk()).toEqual(expected);
  });
});

describe("repository names and heads", () => {
  // GitHub treats both spellings as one repository, so a second spelling must not get a second cap.
  test("names that differ only in case are one repository", () => {
    initStore(dir);
    withStore((s) => {
      s.reserveModelRun(REPO, 1);
      s.recordRefusal(REPO, HEAD, "provenance-form");
    });
    withStore((s) => {
      expect(s.reserveModelRun("Owner/Example", 1)).toBe(false);
      expect(s.hasRefusal("OWNER/example", HEAD)).toBe(true);
    });
  });

  test("names built from prototype members start at zero and are stored like any other", () => {
    initStore(dir);
    const names = ["__proto__/constructor", "constructor/__proto__", "tostring/valueof"];
    withStore((s) => {
      for (const name of names) {
        expect([s.runsToday(name), s.hasRefusal(name, HEAD)]).toEqual([0, false]);
        expect(s.reserveModelRun(name, 5)).toBe(true);
      }
    });
    withStore((s) => expect(names.map((name) => s.runsToday(name))).toEqual([1, 1, 1]));
  });

  test.each(["constructor", "__proto__", "", "owner/example@x", "owner/example/x"])("%p is not a repository name and refuses", (name) => {
    initStore(dir);
    withStore((s) => {
      expect(() => s.reserveModelRun(name, 5)).toThrow(RefusalError);
      expect(() => s.runsToday(name)).toThrow(RefusalError);
      expect(() => s.hasRefusal(name, HEAD)).toThrow(RefusalError);
    });
  });

  // A short or uppercase head would never match the full one the hub asks about.
  test.each(["", "abc1234", "A".repeat(40)])("%p is not a full head commit and refuses", (head) => {
    initStore(dir);
    withStore((s) => {
      expect(() => s.recordRefusal(REPO, head, "identity-hit")).toThrow(RefusalError);
      expect(() => s.hasRefusal(REPO, head)).toThrow(RefusalError);
      expect(() => s.clearRefusal(REPO, head)).toThrow(RefusalError);
    });
  });
});

describe("a store that cannot be trusted", () => {
  test("openStore refuses a missing store rather than starting from zero", () => expect(() => openStore(dir)).toThrow(RefusalError));

  test("a store that is a directory refuses", () => {
    mkdirSync(storePath());
    expect(() => openStore(dir)).toThrow(RefusalError);
  });

  test("a store with every kind of entry opens, whatever its whitespace", () => {
    writeFileSync(storePath(), `${JSON.stringify(holding({ refusals: { [`${REPO}@${HEAD}`]: "identity-hit" }, runs: { [REPO]: { [DAY]: 3 } } }), null, 2).replaceAll("\n", "\r\n")}\r\n`);
    withStore((s) => expect([s.runsToday(REPO), s.hasRefusal(REPO, HEAD)]).toEqual([3, true]));
  });

  const count = (n: unknown) => JSON.stringify(holding({ runs: { [REPO]: { [DAY]: n } } }));
  test.each<[string, string]>([
    ["nothing", ""],
    ["text that is not JSON", "not JSON"],
    ["half a file", JSON.stringify(holding({})).slice(0, 20)],
    ["a list", "[]"],
    ["null", "null"],
    ["an unknown key", JSON.stringify(holding({ extra: 1 }))],
    ["a prototype key", '{"version":1,"refusals":{},"runs":{},"__proto__":{}}'],
    ["no runs", JSON.stringify({ version: 1, refusals: {} })],
    ["another version", JSON.stringify(holding({ version: 2 }))],
    ["runs that is a list", JSON.stringify(holding({ runs: [] }))],
    ["a repository's runs that is null", JSON.stringify(holding({ runs: { [REPO]: null } }))],
    ["a negative count", count(-1)],
    ["a fractional count", count(1.5)],
    ["a count that is text", count("1")],
    ["a count past the safe integers", count(Number.MAX_SAFE_INTEGER + 1)],
    ["a day that does not exist", JSON.stringify(holding({ runs: { [REPO]: { "2026-02-30": 1 } } }))],
    ["a day in another form", JSON.stringify(holding({ runs: { [REPO]: { "2026-11-13T00:00:00Z": 1 } } }))],
    ["runs under a prototype key", '{"version":1,"refusals":{},"runs":{"__proto__":{"2026-11-13":1}}}'],
    ["runs under a name with uppercase, which no lookup would find", JSON.stringify(holding({ runs: { "Owner/Example": { [DAY]: 1 } } }))],
    ["an unknown refusal code", JSON.stringify(holding({ refusals: { [`${REPO}@${HEAD}`]: "toString" } }))],
    ["a refusal with no head", JSON.stringify(holding({ refusals: { [REPO]: "identity-hit" } }))],
    ["a refusal with a short head", JSON.stringify(holding({ refusals: { [`${REPO}@abc1234`]: "identity-hit" } }))],
    ["a refusal under a name with uppercase", JSON.stringify(holding({ refusals: { [`Owner/Example@${HEAD}`]: "identity-hit" } }))],
    ["a repeated key, which JSON.parse would drop", `{"version":1,"refusals":{},"runs":{"${REPO}":{"${DAY}":9}},"runs":{}}`],
  ])("a store holding %s refuses and is left as it was", (_label, text) => {
    writeFileSync(storePath(), text);
    expect(() => openStore(dir, NOON)).toThrow(RefusalError);
    expect(readFileSync(storePath(), "utf8")).toBe(text);
    expect(readdirSync(dir)).toEqual([STORE_FILE]);
  });

  test("a refusal names no path and quotes nothing from the store", () => {
    writeStore(holding({ runs: { "owner/private-name": { [DAY]: -1 } } }));
    const messages = [refusalOf(() => openStore(dir))];
    writeFileSync(lockPath(), "");
    messages.push(refusalOf(() => openStore(dir)), refusalOf(() => initStore(dir)));
    for (const message of messages) {
      expect(message).not.toContain("private-name");
      expect(message).not.toContain(dir.slice(dir.lastIndexOf("state-")));
    }
  });
});

describe("a write that does not finish", () => {
  test("a crash between the temp file and the rename keeps the old store, and the next write works", () => {
    initStore(dir);
    withStore((s) => s.reserveModelRun(REPO, 5));
    writeFileSync(`${storePath()}.tmp`, '{"version":1,"ru');
    withStore((s) => {
      expect(s.runsToday(REPO)).toBe(1);
      expect(s.reserveModelRun(REPO, 5)).toBe(true);
    });
    expect(readdirSync(dir)).toEqual([STORE_FILE]);
    expect(withStore((s) => s.runsToday(REPO))).toBe(2);
  });

  // A directory in the store's place makes the rename fail on every platform.
  test("a failed write refuses, and the store does not count what it could not save", () => {
    initStore(dir);
    const store = openStore(dir, NOON);
    const aside = join(dir, "aside");
    renameSync(storePath(), aside);
    mkdirSync(storePath());
    expect(() => store.reserveModelRun(REPO, 5)).toThrow(RefusalError);
    expect(() => store.recordRefusal(REPO, HEAD, "identity-hit")).toThrow(RefusalError);
    rmSync(storePath(), { recursive: true });
    renameSync(aside, storePath());
    expect([store.runsToday(REPO), store.hasRefusal(REPO, HEAD)]).toEqual([0, false]);
    expect(store.reserveModelRun(REPO, 1)).toBe(true);
    store.close();
    expect(withStore((s) => [s.runsToday(REPO), s.hasRefusal(REPO, HEAD)])).toEqual([1, false]);
  });
});
