/** Default tab-group name: which project the caller is working on. */

import { existsSync } from "node:fs";
import path from "node:path";

/** Longest group title sent to the browser; the tab strip cuts names much earlier. */
export const MAX_GROUP_NAME = 60;

/**
 * The name of the git repository `cwd` is in (its root directory; a worktree
 * counts as its own), else of `cwd` itself. Undefined when there is no name
 * (the file system root). Reads the client's directory: the daemon runs
 * elsewhere, so the CLI and the MCP server call this, never the daemon.
 */
export function projectNameFor(cwd: string = process.cwd()): string | undefined {
  const start = path.resolve(cwd);
  for (let dir = start; ; dir = path.dirname(dir)) {
    // `.git` is a directory in a clone and a file in a worktree or submodule.
    if (existsSync(path.join(dir, ".git"))) return path.basename(dir) || undefined;
    if (path.dirname(dir) === dir) break;
  }
  return path.basename(start) || undefined;
}

/** projectNameFor(), but never a failure: the working directory may have been deleted. */
export function defaultGroupName(): string | undefined {
  try {
    return projectNameFor()?.slice(0, MAX_GROUP_NAME);
  } catch {
    return undefined;
  }
}
