// The path check for every operator-only file or directory (#146). Those hold private repository
// names, so they live outside every checkout: one `git add -A` in a checkout of this public
// repository would publish them. Every ancestor of the real path is checked for a .git entry, file
// or directory, which also covers a worktree's parent clone that the reviewer's own REPO_ROOT does
// not contain. Anything that cannot be checked refuses.
//
// A reason is a phrase the caller puts its own noun in front of ("the hub config file is a symbolic
// link"). It never carries the path, which holds the workstation username.

import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

// A test seam. No caller passes it outside a test.
export interface PolicyFsOps {
  lstatSync: (path: string) => { isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean };
  realpathSync: (path: string) => string;
}

const REAL_FS: PolicyFsOps = { lstatSync, realpathSync: (path) => realpathSync.native(path) };

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function checkOutsideCheckout(
  path: string,
  kind: "file" | "dir",
  fs: Partial<PolicyFsOps> = {},
): { ok: true; real: string } | { ok: false; reason: string } {
  const ops: PolicyFsOps = { ...REAL_FS, ...fs };
  if (typeof path !== "string" || !isAbsolute(path)) return { ok: false, reason: "must be named by an absolute path" };

  let stat: ReturnType<PolicyFsOps["lstatSync"]>;
  try {
    stat = ops.lstatSync(path);
  } catch {
    return { ok: false, reason: "cannot be read" };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: "is a symbolic link" };
  if (kind === "file" && !stat.isFile()) return { ok: false, reason: "is not a regular file" };
  if (kind === "dir" && !stat.isDirectory()) return { ok: false, reason: "is not a directory" };

  let real: string;
  try {
    real = ops.realpathSync(path);
  } catch {
    return { ok: false, reason: "has a real path that cannot be resolved" };
  }
  // A directory can be a checkout's own root, so its search starts at itself.
  for (let dir = kind === "dir" ? real : dirname(real); ; ) {
    try {
      ops.lstatSync(join(dir, ".git"));
      return { ok: false, reason: "sits inside a git checkout and must move outside every checkout" };
    } catch (error) {
      if (!isMissing(error)) return { ok: false, reason: "cannot be checked, because a directory above it cannot be searched for a git checkout" };
    }
    const parent = dirname(dir);
    if (parent === dir) return { ok: true, real };
    dir = parent;
  }
}
