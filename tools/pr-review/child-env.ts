// The environment every claude process the reviewer starts gets (#146, I1 and I6 of the spec), the version
// check included. So do the ps and taskkill that end one (runner.ts), the child that parses workflow YAML
// (ci-pins.ts), the two phases the hub starts, and the git children of the phases and the hub. The git
// children of review and of the acceptance harness and the gh child of premerge do not get it yet, and
// tools/publish has a list of its own (exec.ts). The operator's session can hold tokens that write to
// GitHub or read a 1Password vault, and a copy of its environment would hand them to the process that
// reads pull request text. So a child is handed the names listed here and nothing else. It is a list of what to keep,
// not of what to strip, because a token variable nobody thought of has to be dropped too.

import { RefusalError } from "./types";

// What a program needs to start, and what the claude CLI needs to find its stored login: the profile
// variables on Windows, HOME and the XDG directories elsewhere, and CLAUDE_CONFIG_DIR on both. None
// of these holds a secret. Every name is uppercase, which allowlistedEnv() relies on.
export const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
  "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "USER", "LOGNAME", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
];

// The model credential. It is never taken from the parent: a caller that holds one passes it in.
export const CHILD_ENV_EXTRA_ALLOWED: readonly string[] = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];

// Set, this makes Bun print the headers of every request to stderr, the Authorization header included. So
// every command that sends the App key's token or an installation token calls this before it reads stdin.
// Bun ignores some values, "false" among them, but which ones is Bun's to change, so any value refuses, an
// empty one included, and so does any letter case, which Windows ignores.
const VERBOSE_FETCH = "BUN_CONFIG_VERBOSE_FETCH";

export function requireQuietFetch(env: Record<string, string | undefined> = process.env): void {
  // Asked by its exact name as well: process.env does not list this one when the process itself set it.
  if (env[VERBOSE_FETCH] !== undefined || Object.keys(env).some((name) => name.toUpperCase() === VERBOSE_FETCH && env[name] !== undefined)) {
    throw new RefusalError(`${VERBOSE_FETCH} is set, and with it Bun can print the credential of every request. Unset it and run again`, "verbose-fetch");
  }
}

// Names match whatever their case, because Windows treats them so, and the parent's spelling is kept.
// When two names differ only in case, the listed spelling wins, or the first when neither is listed.
// Windows would read both as one variable, so passing both would leave the child's value to chance,
// and the listed spelling is the one identity.ts reads.
export function allowlistedEnv(
  parent: Record<string, string | undefined>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  const names = Object.keys(parent);
  for (const listed of CHILD_ENV_ALLOWLIST) {
    const spellings = names.filter((name) => name.toUpperCase() === listed && parent[name] !== undefined);
    const name = spellings.includes(listed) ? listed : spellings[0];
    const value = name === undefined ? undefined : parent[name];
    if (name !== undefined && value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (!CHILD_ENV_EXTRA_ALLOWED.includes(name)) {
      throw new RefusalError("a child process was given a variable that is not a model credential");
    }
    env[name] = value;
  }
  return env;
}
