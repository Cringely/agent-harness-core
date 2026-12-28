// The hub's durable record (#146): which heads phase B refused for a reason a rerun would repeat,
// and how many model runs each repository has started on each UTC day. It bounds what the reviewer
// spends, so a store that is missing, unreadable or invalid refuses. Reading one as empty would hand
// every repository a fresh cap. The only way to start from zero is initStore, an operator's step.
//
// One lock file covers a whole open store, so the copy in memory is the only live one and two hub
// runs cannot both count from the same number. A crash leaves the lock behind on purpose: nothing
// here can tell a crashed run from a slow one, so the operator deletes it by hand.
//
// The file holds private repository names, so it is refused inside any checkout, and no refusal
// quotes a path or anything read from it.
//
// hub.ts creates the store and clears a refusal from it, and its preflight() opens it. No hub command
// records a refusal or counts a run yet, so nothing is capped today (#146).

import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkOutsideCheckout } from "./outside-checkout";
import { DETERMINISTIC_REFUSAL_CODES, RefusalError, SHA_RE, parseRepo, type DeterministicRefusalCode } from "./types";

export const STORE_FILE = "hub-store.json";
export const LOCK_FILE = "hub-store.lock";

export interface HubStore {
  hasRefusal(repo: string, head: string): boolean;
  recordRefusal(repo: string, head: string, code: DeterministicRefusalCode): void;
  // Whether there was one to clear.
  clearRefusal(repo: string, head: string): boolean;
  // Counts one model run and returns true, or returns false when today's count has reached the cap.
  // The count is on disk before this returns, so a run that then crashes is still counted.
  reserveModelRun(repo: string, cap: number): boolean;
  runsToday(repo: string): number;
  close(): void;
}

// Maps, so a name such as __proto__ is a key like any other. Refusals are keyed `<repo>@<head>`,
// and runs by repository, then by day.
interface StoreState {
  readonly refusals: ReadonlyMap<string, DeterministicRefusalCode>;
  readonly runs: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

// GitHub reads two spellings of a name that differ only in case as one repository, so both have to
// reach one count.
function repoKey(repo: string): string {
  if (parseRepo(repo) === null) throw new RefusalError("the hub store was asked about something that is not an owner/name repository");
  return repo.toLowerCase();
}

function refusalKey(repo: string, head: string): string {
  if (!SHA_RE.test(head)) throw new RefusalError("the hub store was asked about a head that is not a full commit SHA");
  return `${repoKey(repo)}@${head}`;
}

function isRefusalCode(value: unknown): value is DeterministicRefusalCode {
  return (DETERMINISTIC_REFUSAL_CODES as readonly unknown[]).includes(value);
}

function isStoredRepo(key: string): boolean {
  return parseRepo(key) !== null && key === key.toLowerCase();
}

function isStoredRefusal(key: string): boolean {
  const at = key.lastIndexOf("@");
  return at !== -1 && isStoredRepo(key.slice(0, at)) && SHA_RE.test(key.slice(at + 1));
}

function isUtcDay(key: string): boolean {
  const date = new Date(`${key}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === key;
}

function invalid(rule: string): RefusalError {
  return new RefusalError(`the hub store is invalid (${rule}). It was left as it is`);
}

function entriesOf(value: unknown): [string, unknown][] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid("a part of it is not an object");
  return Object.entries(value);
}

function parseStore(text: string): StoreState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("it is not JSON");
  }
  const top = new Map(entriesOf(parsed));
  if (top.size !== 3 || top.get("version") !== 1 || !top.has("refusals") || !top.has("runs")) {
    throw invalid("it must hold version 1, refusals and runs, and nothing else");
  }
  const refusals = new Map<string, DeterministicRefusalCode>();
  for (const [key, code] of entriesOf(top.get("refusals"))) {
    if (!isStoredRefusal(key) || !isRefusalCode(code)) throw invalid("a refusal must be a lowercase repository and full head with a known code");
    refusals.set(key, code);
  }
  const runs = new Map<string, Map<string, number>>();
  for (const [repo, value] of entriesOf(top.get("runs"))) {
    if (!isStoredRepo(repo)) throw invalid("a run count must sit under a lowercase owner/name");
    const days = new Map<string, number>();
    for (const [day, count] of entriesOf(value)) {
      if (!isUtcDay(day) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
        throw invalid("a run count must be a day and a whole number from zero");
      }
      days.set(day, count);
    }
    runs.set(repo, days);
  }
  // JSON.parse keeps the last of two repeated keys, which could drop a count without a word. No valid
  // key or value holds whitespace, so the text and the parsed value agree once it is removed.
  if (text.replace(/\s/g, "") !== JSON.stringify(parsed)) throw invalid("it repeats a key or spells a value in another form");
  return { refusals, runs };
}

function storeDir(dir: string): string {
  const location = checkOutsideCheckout(dir, "dir");
  if (!location.ok) throw new RefusalError(`the hub store's directory ${location.reason}`);
  return location.real;
}

function takeLock(dir: string): void {
  try {
    closeSync(openSync(join(dir, LOCK_FILE), "wx", 0o600));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "EEXIST") {
      throw new RefusalError("the hub store is locked: another hub run holds it, or one crashed and left its lock file behind");
    }
    throw new RefusalError("the hub store's lock file cannot be created");
  }
}

function releaseLock(dir: string): void {
  try {
    rmSync(join(dir, LOCK_FILE), { force: true });
  } catch {
    throw new RefusalError("the hub store's lock file cannot be removed, so the next hub run will refuse until it is deleted");
  }
}

function readStore(dir: string): StoreState {
  const location = checkOutsideCheckout(join(dir, STORE_FILE), "file");
  if (!location.ok) throw new RefusalError(`the hub store file ${location.reason}. A new store needs its own init step`);
  let text: string;
  try {
    text = readFileSync(location.real, "utf8");
  } catch {
    throw new RefusalError("the hub store file cannot be read");
  }
  return parseStore(text);
}

// The new content replaces the old in one rename, so a crash leaves the whole old store or the whole
// new one. It is flushed first, or a power cut could keep the rename and lose the content. The lock
// makes this the only writer, so one fixed temp name is enough, and a crash's leftover is replaced
// here. "wx" after the removal never writes through a link left under that name.
function writeStore(dir: string, state: StoreState): void {
  const content = {
    version: 1,
    refusals: Object.fromEntries(state.refusals),
    runs: Object.fromEntries([...state.runs].map(([repo, days]) => [repo, Object.fromEntries(days)])),
  };
  const temp = join(dir, `${STORE_FILE}.tmp`);
  try {
    rmSync(temp, { force: true });
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(content));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(dir, STORE_FILE));
  } catch {
    throw new RefusalError("the hub store cannot be written");
  }
}

function storeExists(dir: string): boolean {
  try {
    // lstat, so a dangling link counts as a store that is there.
    lstatSync(join(dir, STORE_FILE));
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return false;
    throw new RefusalError("the hub store file cannot be checked");
  }
}

// Creates an empty store in a directory that already exists. It refuses over an existing store,
// whatever that holds, so it can never reset a count.
export function initStore(dir: string): void {
  const real = storeDir(dir);
  takeLock(real);
  try {
    if (storeExists(real)) throw new RefusalError("a hub store already exists there, and its init step never replaces one");
    writeStore(real, { refusals: new Map(), runs: new Map() });
  } finally {
    releaseLock(real);
  }
}

export function openStore(dir: string, now: () => Date = () => new Date()): HubStore {
  const real = storeDir(dir);
  // Locked before the read, so no other run can write between the two.
  takeLock(real);
  let state: StoreState;
  try {
    state = readStore(real);
  } catch (error) {
    releaseLock(real);
    throw error;
  }

  let open = true;
  // After close() another run may hold the lock, so a read here could be stale and a write could undo
  // that run's.
  const current = (): StoreState => {
    if (!open) throw new RefusalError("the hub store was used after it was closed");
    return state;
  };
  // Disk first. When the write fails, memory still matches the file.
  const save = (next: StoreState): void => {
    writeStore(real, next);
    state = next;
  };
  const today = (): string => now().toISOString().slice(0, 10);

  return {
    hasRefusal: (repo, head) => current().refusals.has(refusalKey(repo, head)),
    recordRefusal(repo, head, code) {
      const { refusals, runs } = current();
      const key = refusalKey(repo, head);
      if (!isRefusalCode(code)) throw new RefusalError("the hub store was given a refusal code it does not record");
      save({ refusals: new Map(refusals).set(key, code), runs });
    },
    clearRefusal(repo, head) {
      const { refusals, runs } = current();
      const key = refusalKey(repo, head);
      if (!refusals.has(key)) return false;
      const rest = new Map(refusals);
      rest.delete(key);
      save({ refusals: rest, runs });
      return true;
    },
    reserveModelRun(repo, cap) {
      const { refusals, runs } = current();
      const key = repoKey(repo);
      if (!Number.isSafeInteger(cap)) throw new RefusalError("the hub store was given a daily cap that is not a whole number");
      const day = today();
      const days = runs.get(key) ?? new Map<string, number>();
      const count = days.get(day) ?? 0;
      if (count >= cap) return false;
      save({ refusals, runs: new Map(runs).set(key, new Map(days).set(day, count + 1)) });
      return true;
    },
    runsToday: (repo) => current().runs.get(repoKey(repo))?.get(today()) ?? 0,
    close() {
      if (!open) return;
      open = false;
      releaseLock(real);
    },
  };
}
