// Starts a process that outlives its parent: hidden on Windows (no console
// window flashing), detached, stdin closed, output appended to a log. A hook
// starts the sweep this way, because the sweep closes the hook's own pane and
// removes the worktree the hook runs in.

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "cli.ts");

/** bun on this checkout's cli.ts, with `args`. */
export function agentDevArgv(args: string[]): string[] {
  return [process.execPath, CLI, ...args];
}

/** Starts `argv` detached in `cwd`, appending its output to `log`. Returns the child's pid. */
export function detached(argv: string[], log: string, cwd: string, env: Record<string, string | undefined> = process.env): number {
  const fd = openSync(log, "a");
  try {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, windowsHide: true, stdio: ["ignore", fd, fd] });
    child.unref();
    return child.pid ?? 0;
  } finally {
    closeSync(fd);
  }
}
