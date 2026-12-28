// GitHub App authentication for the reviewer (#120). By the operator's ruling of 2026-09-11 the
// private key lives in 1Password and reaches this process only on stdin, piped from `op read`, so it
// never exists as a file this tool could misplace. It is parsed once and never leaves this file: no
// log line, error message, environment variable or child process carries it. The installation token
// it mints lives in the caller's memory for one run and is never written to disk.
//
// Permissions. Every run reads the App's configured permissions with the JWT and refuses to continue
// if the App holds anything outside the allowlist below, so an App widened later in the GitHub UI
// stops the tool rather than silently lending it the new reach. The token request names one profile's
// permissions (TOKEN_PROFILES below), and the granted set must match that profile. The minted token is
// also checked against the one repository it was requested for: GitHub docs describe an installation
// token as narrowed by `repositories`, and this tool refuses one that comes back describing more than
// that. Issues and issue comments on a public repository can be read under GitHub's documented
// allowance ("can be used without authentication or the aforementioned permissions if only public
// resources are requested"), but the tool also reviews private repositories, where that allowance
// does not apply. The check-runs listing there returns 403 "Resource not accessible by integration"
// without checks: read (#314). The workflow runs and jobs behind a check need actions. So the App holds
// checks, issues and actions, and every token requests all three, at read only (#146). GitHub answers a
// request for a permission the installation has not been granted with a 422, and the run stops there.
//
// Every fetch in this file carries either the App JWT or the request that mints the installation
// token, so every one of them passes `redirect: "error"`: whether Bun strips the Authorization
// header on a cross-origin redirect is unverified, and a same-origin redirect (a renamed repository)
// should fail closed rather than silently follow.

import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { RefusalError, parseRepo, type InstallationToken, type TokenMinter } from "./types";

export const GITHUB_API = "https://api.github.com";

// contents: write is allowed on the App but never on a token (measured live, 2026-09-14). GitHub
// counts an App's APPROVED review toward the ruleset only when the App's installation holds contents:
// write, and it evaluates that live from the installation, not from the token that signed the review:
// a review posted with a contents: read token counted once the installation had write. So the App
// needs write for its approval to count, while every token stays at contents: read and is checked
// against its profile in TOKEN_PROFILES below. An installation holding write is refused unless it
// covers selected repositories only (see mint()).
export const APP_PERMISSION_ALLOWLIST: Readonly<Record<string, "read" | "write">> = {
  pull_requests: "write",
  contents: "write",
  metadata: "read",
  checks: "read",
  issues: "read",
  actions: "read",
};

// What each token asks for (#146). "read" can change nothing and is for a process that reads pull
// request text. "post" is for the process that posts the review.
export const TOKEN_PROFILES = {
  read: { contents: "read", pull_requests: "read", checks: "read", issues: "read", actions: "read" },
  post: { contents: "read", pull_requests: "write", checks: "read", issues: "read", actions: "read" },
} as const;

export type TokenProfile = keyof typeof TOKEN_PROFILES;

export function githubHeaders(authorization: string): Record<string, string> {
  return {
    Authorization: authorization,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "agent-harness-core-pr-review",
  };
}

// iat 60 seconds back and exp nine minutes ahead: GitHub allows at most ten, and the margin absorbs
// clock drift in the other direction. GitHub accepts either the numeric App ID or the client ID as
// the issuer.
export function createAppJwt(appId: string, key: KeyObject, nowSeconds: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId })}`;
  return `${signingInput}.${sign("sha256", Buffer.from(signingInput), key).toString("base64url")}`;
}

export type KeyLoad = { ok: true; key: KeyObject } | { ok: false; reason: string };

export function parsePrivateKey(pem: string): KeyLoad {
  try {
    const key = createPrivateKey(pem);
    return key.asymmetricKeyType === "rsa" ? { ok: true, key } : { ok: false, reason: "the key is not an RSA private key" };
  } catch {
    return { ok: false, reason: "stdin did not carry a parseable private key" };
  }
}

// A terminal on stdin means nothing was piped, so refusing before reading keeps a key from ever
// being typed or echoed on a console terminal. That refusal is only as good as `isTTY`, though:
// under Git Bash's mintty, the shell the live commands run from, a native Windows program sees
// stdin as a pipe even when the operator forgot the `op read | ...` in front of it, so `isTTY`
// cannot catch that case. The bound below is what actually catches a missing pipe there: a run
// with nothing arriving on stdin times out instead of waiting forever for someone to type or paste
// a key (a paste inside the bound still works and still succeeds).
export async function readPrivateKey(
  stdin: { isTTY: boolean; read: () => Promise<string> },
  options: { timeoutMs?: number } = {},
): Promise<KeyLoad> {
  if (stdin.isTTY) return { ok: false, reason: "stdin is a console terminal; pipe the key in from op read" };
  const timeoutMs = options.timeoutMs ?? 60_000;
  let timer: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<KeyLoad>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, reason: `no key arrived on stdin within ${Math.round(timeoutMs / 1000)} seconds; pipe it from op read` }),
      timeoutMs,
    );
  });
  const read = stdin.read().then((pem): KeyLoad => (pem.trim() === "" ? { ok: false, reason: "stdin carried no key" } : parsePrivateKey(pem)));
  try {
    return await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer!);
  }
}

// The App's own permissions, against the allowlist. A minted token is checked by
// checkTokenPermissions below, which is stricter.
export function checkPermissions(permissions: unknown): string | null {
  if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) return "GitHub returned no permission set";
  const granted = permissions as Record<string, unknown>;
  for (const [name, level] of Object.entries(granted)) {
    // Object.hasOwn, not a bracket lookup: the allowlist is a plain object, so
    // APP_PERMISSION_ALLOWLIST["constructor"] resolves through Object.prototype instead of coming
    // back undefined, and JSON.parse gives "__proto__" as a real own key rather than routing through
    // the accessor. Either name would pass the old `=== undefined` check and then dodge the level
    // check too, since the resolved "allowed" value is a function or Object.prototype, not "read".
    if (!Object.hasOwn(APP_PERMISSION_ALLOWLIST, name)) return `the App holds a permission outside the allowlist: ${name}`;
    const allowed = APP_PERMISSION_ALLOWLIST[name] as "read" | "write";
    if (level !== "read" && level !== "write") return `the App's ${name} permission has an unrecognised level`;
    if (level === "write" && allowed === "read") return `the App holds ${name}: write where the allowlist grants read`;
  }
  if (granted.pull_requests !== "write") return "the App lacks pull_requests: write";
  return null;
}

// A minted token must hold its profile's permissions, each at exactly the requested level, and
// nothing else. metadata: read is the one extra allowed, because GitHub adds it to every token.
// Object.hasOwn for the reason given in checkPermissions. The messages name only this file's own
// permissions, never a name GitHub sent.
export function checkTokenPermissions(granted: unknown, profile: TokenProfile): string | null {
  if (typeof granted !== "object" || granted === null || Array.isArray(granted)) return "GitHub returned no permission set";
  const held = granted as Record<string, unknown>;
  const requested = TOKEN_PROFILES[profile];
  for (const name of Object.keys(held)) {
    if (name !== "metadata" && !Object.hasOwn(requested, name)) return "the token holds a permission that was not requested";
  }
  if (Object.hasOwn(held, "metadata") && held.metadata !== "read") return "the token's metadata permission is not read";
  for (const [name, level] of Object.entries(requested)) {
    if (!Object.hasOwn(held, name)) return `the token lacks ${name}: ${level}`;
    const actual = held[name];
    if (actual !== "read" && actual !== "write") return `the token's ${name} permission has an unrecognized level`;
    if (actual !== level) return `the token holds ${name}: ${actual} where ${level} was requested`;
  }
  return null;
}

const APP_ID = /^[A-Za-z0-9.]+$/;

// GitHub answered 404 for the repository's installation: the App is not installed on that repository.
// Its own class because the hub (hub.ts) goes on to the next repository after this one, and stops on any
// other failure to mint.
export class NotInstalledError extends Error {}

export class AppTokenMinter implements TokenMinter {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly options: { appId: string; key: KeyObject; repo: string; profile: TokenProfile; fetchImpl?: typeof fetch; now?: () => number },
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async mint(): Promise<InstallationToken> {
    if (!APP_ID.test(this.options.appId)) throw new Error("the App id must be the numeric App ID or the client ID");
    const parsed = parseRepo(this.options.repo);
    if (parsed === null) throw new Error("the repository must be given as owner/name");
    const { owner, name } = parsed;
    // Checked at run time because CI does not type-check. JSON.stringify drops an undefined
    // permissions value, and GitHub answers a request without one with every permission the App
    // holds, contents: write included.
    const { profile } = this.options;
    if (!Object.hasOwn(TOKEN_PROFILES, profile)) throw new Error("the token profile must be one named in TOKEN_PROFILES");
    const headers = githubHeaders(`Bearer ${createAppJwt(this.options.appId, this.options.key, Math.floor(this.now() / 1000))}`);

    const app = await this.call("GET", "/app", headers);
    const appProblem = checkPermissions(app.permissions);
    if (appProblem) throw new RefusalError(`refusing to mint a token: ${appProblem}`);

    const installation = await this.call("GET", `/repos/${owner}/${name}/installation`, headers);
    if (!Number.isInteger(installation.id)) throw new Error("GitHub returned no installation id for this repository");
    // The App may hold contents: write, so an installation covering all repositories would lend that
    // push access to every one of them. Only an exact "selected" passes; missing or any other value
    // refuses before a token is requested.
    if (installation.repository_selection !== "selected") {
      throw new RefusalError(
        `refusing to mint a token: the installation's repository_selection is ${JSON.stringify(installation.repository_selection) ?? "missing"}, not "selected"`,
      );
    }

    const minted = await this.call("POST", `/app/installations/${installation.id}/access_tokens`, headers, {
      repositories: [name],
      permissions: TOKEN_PROFILES[profile],
    });
    const tokenProblem = checkTokenPermissions(minted.permissions, profile);
    if (tokenProblem) throw new RefusalError(`refusing the minted token: ${tokenProblem}`);
    if (minted.repository_selection !== "selected") {
      throw new RefusalError(`refusing the minted token: repository_selection is ${JSON.stringify(minted.repository_selection)}, not "selected"`);
    }
    if (minted.repositories !== undefined) {
      // F1: repository_selection alone is not the narrowing check; a present-but-malformed
      // repositories field (null, a string, an array-like object) must not skip it. Only "absent"
      // is licensed to skip; every other non-array shape refuses rather than falling through.
      if (!Array.isArray(minted.repositories)) {
        throw new RefusalError("refusing the minted token: repositories is present but not an array");
      }
      const names = (minted.repositories as Array<Record<string, unknown>>).map((repository) => repository.name);
      if (names.length !== 1 || names[0] !== name) {
        throw new RefusalError("refusing the minted token: repositories does not name exactly the requested repository");
      }
    }
    if (typeof minted.token !== "string" || minted.token === "") throw new Error("GitHub returned no installation token");
    return { token: minted.token, expiresAt: String(minted.expires_at) };
  }

  private async call(method: "GET" | "POST", path: string, headers: Record<string, string>, body?: unknown): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${GITHUB_API}${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
    });
    if (!response.ok) {
      const Failure = response.status === 404 && path.endsWith("/installation") ? NotInstalledError : Error;
      throw new Failure(`GitHub ${method} ${path} returned ${response.status}`);
    }
    return (await response.json()) as Record<string, unknown>;
  }
}
