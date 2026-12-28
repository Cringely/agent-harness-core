// The secrets the hub is handed (#146): one piped text on stdin, each secret in a frame of its own,
//
//   HUB-FRAME <name>
//   <content>
//   HUB-FRAME-END <name>
//
// written by the operator's script around one `op read` each. A line ends in LF or CRLF. The content is
// everything after the line break that ends the first line and before the line break in front of the end
// line. Nothing else is trimmed or changed, so a secret that itself ends in a line break keeps it when a
// second one follows, and CRLF inside a secret stays CRLF.
//
// Exactly the expected names, each once, in any order, and nothing but blank lines outside a frame. Text
// that is nearly a frame line refuses wherever it stands, inside a secret too: read as content, a
// mistyped end line would run one secret on into the next. A refusal names the rule and at most the
// expected frame. It never quotes the input.

import { readPiped } from "./child-input";
import type { HubConfig } from "./types";

// Four secrets of a few KiB each for one App. The term list, the largest, is at most 64 KiB.
export const MAX_FRAMES_BYTES = 1_000_000;
const FRAME_LINE_RE = /^HUB-FRAME(-END)? ([a-z0-9:-]{1,64})$/;

export type FramesLoad = { ok: true; frames: ReadonlyMap<string, string> } | { ok: false; reason: string };

export function parseSecretFrames(raw: string, expected: readonly string[]): FramesLoad {
  const refused = (rule: string): FramesLoad => ({ ok: false, reason: `the secret input ${rule}` });
  if (Buffer.byteLength(raw, "utf8") > MAX_FRAMES_BYTES) return refused(`is larger than ${MAX_FRAMES_BYTES} bytes`);
  // Decoding put this character in place of bytes that were not UTF-8. A name changed that way would
  // never be found by the identity scan.
  if (raw.includes("\uFFFD")) return refused("is not UTF-8 text");
  if (/\r(?!\n)/.test(raw)) return refused("holds a carriage return that is not part of a line ending");

  const lines = raw.split("\n");
  const frames = new Map<string, string>();
  let open: { name: string; firstLine: number } | null = null;
  for (const [i, line] of lines.entries()) {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!/hub-frame/i.test(text)) {
      if (open === null && text.trim() !== "") return refused("holds text outside every frame");
      continue;
    }
    const match = FRAME_LINE_RE.exec(text);
    if (match === null) return refused("holds a frame line that is not in the exact form, alone on its line");
    const name = match[2]!;
    if (match[1] === undefined) {
      if (open !== null) return refused(`opens another frame inside ${open.name}`);
      if (!expected.includes(name)) return refused("holds a frame that is not expected");
      if (frames.has(name)) return refused(`holds ${name} twice`);
      open = { name, firstLine: i + 1 };
      continue;
    }
    if (open === null) return refused("ends a frame with no frame open");
    if (open.name !== name) return refused(`ends another frame inside ${open.name}`);
    const content = lines.slice(open.firstLine, i).join("\n").replace(/\r$/, "");
    // What a failed `op read` leaves.
    if (content.trim() === "") return refused(`has nothing in ${name}`);
    frames.set(name, content);
    open = null;
  }
  if (open !== null) return refused(`never ends ${open.name}`);
  const missing = expected.find((name) => !frames.has(name));
  return missing === undefined ? { ok: true, frames } : refused(`has no ${missing} frame`);
}

export async function readSecretFrames(
  stdin: { isTTY: boolean; read: () => Promise<string> },
  expected: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<FramesLoad> {
  const piped = await readPiped(stdin, options.timeoutMs);
  return piped.ok ? parseSecretFrames(piped.text, expected) : piped;
}

// Every App in the config, whether or not an entry uses it.
export function frameRefs(config: HubConfig): Array<{ name: string; ref: string }> {
  return [
    ...Object.entries(config.apps).flatMap(([name, app]) => [
      { name: `app-id:${name}`, ref: app.appIdRef },
      { name: `app-key:${name}`, ref: app.keyRef },
    ]),
    { name: "identity", ref: config.identityRef },
    { name: "public-scan", ref: config.publicScanRef },
  ];
}

export function frameNames(config: HubConfig): string[] {
  return frameRefs(config).map(({ name }) => name);
}
