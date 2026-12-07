// A lock that works across processes. A herdr event and a `work` run are
// separate processes that can touch the slot table at the same moment, and a
// lost update would start workers past the seat limit.
//
// Bun has no file lock (no flock, no msvcrt.locking), so the lock is a file
// that only one process can create: open with "wx" fails if it exists. The
// file holds "<pid> <time> <token>". A waiter retries every 10 ms up to a
// deadline. A lock whose process has exited is stale and is taken over; the
// takeover itself is guarded by a second "wx" file, so two waiters can never
// both remove a stale lock and both believe they hold it.

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";

export const LOCK_WAIT_MS = 10_000;
const POLL_MS = 10;
// An empty lock file is a holder that created it and has not yet written its
// pid, or one that died in between. Only age tells them apart.
const EMPTY_STALE_MS = 5_000;
// A takeover guard this old belongs to a process that died mid-takeover.
const GUARD_STALE_MS = 5_000;

/** The lock is still held by a live process after the wait. */
export class LockBusy extends Error {
  override name = "LockBusy";
}

/** Another `work` run on the same repo still holds its lock. */
export class WorkBusy extends Error {
  override name = "WorkBusy";
}

export interface LockOptions {
  waitMs?: number;
  emptyStaleMs?: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else. Only ESRCH means gone.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function tryCreate(path: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    // Windows reports a file that is mid-delete as EPERM: it is about to be free.
    if ((err as NodeJS.ErrnoException).code === "EPERM") return false;
    throw err;
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return true;
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null; // gone, or mid-delete
  }
}

function ageMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function isStale(content: string, path: string, emptyStaleMs: number): boolean {
  const pid = Number.parseInt(content.split(" ")[0] ?? "", 10);
  if (!content.trim() || !Number.isFinite(pid)) return ageMs(path) >= emptyStaleMs;
  return !alive(pid);
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/** Removes `path` if it still holds exactly `stale`. One process at a time. */
export function takeOver(path: string, stale: string): void {
  const guard = `${path}.takeover`;
  if (!tryCreate(guard, `${process.pid}\n`)) {
    if (ageMs(guard) >= GUARD_STALE_MS) unlinkQuiet(guard);
    return;
  }
  try {
    if (read(path) === stale) unlinkQuiet(path);
  } finally {
    unlinkQuiet(guard);
  }
}

/** Runs `fn` while holding the lock at `path`, and always lets go after. */
export async function withLock<T>(path: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS;
  const emptyStaleMs = opts.emptyStaleMs ?? EMPTY_STALE_MS;
  const mine = `${process.pid} ${new Date().toISOString()} ${crypto.randomUUID()}\n`;
  const deadline = Date.now() + waitMs;
  while (!tryCreate(path, mine)) {
    const held = read(path);
    if (held !== null && isStale(held, path, emptyStaleMs)) {
      takeOver(path, held);
      if (tryCreate(path, mine)) break;
    }
    if (Date.now() >= deadline) {
      const who = held?.split(" ")[0] || "an unknown process";
      throw new LockBusy(`${path} is still held by process ${who} after ${waitMs / 1000}s`);
    }
    await Bun.sleep(POLL_MS);
  }
  try {
    return await fn();
  } finally {
    // Only our own lock: never remove one a takeover has since handed to another.
    if (read(path) === mine) unlinkQuiet(path);
  }
}
