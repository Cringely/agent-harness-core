// What the hub hands a phase of a review (#146): one JSON object on stdin, holding a GitHub token and
// what the operator configured. stdin, because an argument or an environment variable can be read by
// other processes and is handed on to children. The token stays in this process's memory.
//
// Every key is required and no other is allowed, at every level, so a sender that says something this
// version does not know is refused, not half read. A reason is fixed text, or names a key and a rule. It
// never quotes the input, and nothing here passes on an error of the JSON parser, which can.
//
// The input does not say which permissions its token has, and no phase can tell: the token's text does
// not show them. They are fixed where the token is minted. app-auth.ts asks for one profile and refuses a
// token that comes back with any other permission, and the hub has to ask for "read" for the phase that
// reads pull request text.

import { hasExactKeys, isPlainObject } from "./findings";
import { hasRepeatedKey, parseRepoEntry } from "./hub-config";
import { parseIdentityJson } from "./identity";
import { parsePublicScan, type PublicScan } from "./public-scan";
import { RefusalError, type InstallationToken, type RepoPolicy, type TokenMinter } from "./types";

export interface ChildInput {
  token: string;
  identity: { names: string[]; emails: string[] };
  entry: RepoPolicy;
  botUserId: number;
  publicScan: PublicScan | null;
}

// The hub config and the term list are each at most 64 KiB, so a real input is far below this.
export const MAX_CHILD_INPUT_BYTES = 1_000_000;
const READ_TIMEOUT_MS = 60_000;
// Not GitHub's form for a token, which GitHub changes: an installation token was 40 characters and is now
// a few hundred with dots and hyphens in it. This keeps out spaces, line breaks and control characters,
// which do not belong in the Authorization header, and the cap leaves room for a longer token.
const TOKEN_RE = /^[A-Za-z0-9_.-]{20,4096}$/;

type Loaded = { ok: true; value: ChildInput } | { ok: false; reason: string };

const refused = (reason: string): Loaded => ({ ok: false, reason: `the input on stdin ${reason}` });

function parseChildInput(raw: string): Loaded {
  if (raw.trim() === "") return refused("is empty");
  if (Buffer.byteLength(raw, "utf8") > MAX_CHILD_INPUT_BYTES) return refused(`is larger than ${MAX_CHILD_INPUT_BYTES} bytes`);
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed) || !hasExactKeys(parsed, ["token", "identity", "entry", "botUserId", "publicScan"])) {
    return refused("is not an object with exactly the expected keys");
  }
  if (hasRepeatedKey(raw, parsed)) return refused("repeats a key");
  const { token, botUserId } = parsed;
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return refused("has a token that is not in a token's form");
  if (typeof botUserId !== "number" || !Number.isSafeInteger(botUserId) || botUserId < 1) return refused("has a botUserId that is not a positive whole number");
  if (!isPlainObject(parsed.identity) || !hasExactKeys(parsed.identity, ["names", "emails"])) return refused("has an identity without exactly names and emails");
  const identity = parseIdentityJson(JSON.stringify(parsed.identity));
  if (!identity.ok) return refused(`has an identity that ${identity.reason}`);
  let publicScan: PublicScan | null = null;
  if (parsed.publicScan !== null) {
    const scan = parsePublicScan(JSON.stringify(parsed.publicScan));
    if (!scan.ok) return refused(`has a public scan that ${scan.reason}`);
    publicScan = scan.value;
  }
  // Throws a RefusalError, which names a key path and a rule.
  const entry = parseRepoEntry(parsed.entry);
  return { ok: true, value: { token, identity: { names: identity.names, emails: identity.emails }, entry, botUserId, publicScan } };
}

function parseOrRefuse(raw: string): Loaded {
  try {
    return parseChildInput(raw);
  } catch (error) {
    if (error instanceof RefusalError) return refused(`has an invalid ${error.message}`);
    return refused("is not valid JSON, or nests too deeply to check");
  }
}

// A console is refused before it is read, so nobody types a secret into one. The time limit ends a run
// whose sender never closes its end. It is also what catches a missing pipe under Git Bash's mintty, where
// a native Windows program sees stdin as a pipe even when nothing was piped in.
export async function readPiped(
  stdin: { isTTY: boolean; read: () => Promise<string> },
  timeoutMs: number = READ_TIMEOUT_MS,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  if (stdin.isTTY) return { ok: false, reason: "stdin is a console, and the input has to be piped in" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<{ ok: false; reason: string }>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: "no input arrived on stdin in time" }), timeoutMs);
  });
  const read = stdin.read().then(
    (text) => ({ ok: true, text }) as const,
    () => ({ ok: false, reason: "the input on stdin could not be read" }) as const,
  );
  try {
    return await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readChildInput(
  stdin: { isTTY: boolean; read: () => Promise<string> },
  options: { timeoutMs?: number } = {},
): Promise<Loaded> {
  const piped = await readPiped(stdin, options.timeoutMs);
  return piped.ok ? parseOrRefuse(piped.text) : piped;
}

// The token a phase was handed, for GitHubClient, which asks a minter. The field is private at run time
// as well, so printing or serializing this object shows no token. The input carries no expiry and nothing
// reads one.
export class StaticTokenMinter implements TokenMinter {
  readonly #token: string;

  constructor(token: string) {
    this.#token = token;
  }

  async mint(): Promise<InstallationToken> {
    return { token: this.#token, expiresAt: "" };
  }
}
