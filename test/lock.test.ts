// The cross-process lock: one holder at a time, a bounded wait, and a lock
// left by a dead process is taken over rather than blocking forever.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockBusy, takeOver, withLock } from "../src/state/lock.ts";

const HELPER = join(import.meta.dir, "helpers", "lock-holder.ts");
const APPENDER = join(import.meta.dir, "helpers", "lock-append.ts");

function lockPath(): string {
  return join(mkdtempSync(join(tmpdir(), "agent-dev-lock-")), "x.lock");
}

async function deadPid(): Promise<number> {
  const p = Bun.spawn([process.execPath, "-e", "0"]);
  await p.exited;
  return p.pid;
}

describe("withLock", () => {
  test("runs the function, returns its value and removes the lock file", async () => {
    const path = lockPath();
    expect(await withLock(path, async () => (existsSync(path) ? "held" : "not held"))).toBe("held");
    expect(existsSync(path)).toBe(false);
  });

  test("the lock file names the holder's process", async () => {
    const path = lockPath();
    await withLock(path, async () => {
      expect(readFileSync(path, "utf8").split(" ")[0]).toBe(String(process.pid));
    });
  });

  test("an error in the function still releases the lock", async () => {
    const path = lockPath();
    await expect(withLock(path, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(existsSync(path)).toBe(false);
  });

  test("callers in one process take turns, never overlapping", async () => {
    const path = lockPath();
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 10 }, () =>
        withLock(path, async () => {
          inside++;
          most = Math.max(most, inside);
          await Bun.sleep(5);
          inside--;
        }),
      ),
    );
    expect(most).toBe(1);
  });

  test("a second caller waits, then gives up with LockBusy naming the file", async () => {
    const path = lockPath();
    await withLock(path, async () => {
      const t0 = Date.now();
      const err = await withLock(path, async () => 1, { waitMs: 200 }).catch((e) => e);
      expect(err).toBeInstanceOf(LockBusy);
      expect(err.message).toContain("x.lock");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    });
  });

  test("a lock left by a process that has exited is taken over", async () => {
    const path = lockPath();
    writeFileSync(path, `${await deadPid()} 2026-12-07T00:00:00.000Z\n`);
    expect(await withLock(path, async () => "mine", { waitMs: 500 })).toBe("mine");
  });

  test("an empty lock file is waited on while new, and taken over once old", async () => {
    const path = lockPath();
    writeFileSync(path, "");
    // Brand new: its creator may still be writing its pid, so wait.
    await expect(withLock(path, async () => 1, { waitMs: 100 })).rejects.toBeInstanceOf(LockBusy);
    // Old: its creator died between creating and writing it.
    expect(await withLock(path, async () => "mine", { waitMs: 500, emptyStaleMs: 50 })).toBe("mine");
  });

  test("a live process in another program holds the lock until it lets go", async () => {
    const path = lockPath();
    const holder = Bun.spawn([process.execPath, HELPER, path, "400"], { stdout: "pipe" });
    const reader = holder.stdout.getReader();
    await reader.read(); // "locked"
    const t0 = Date.now();
    await expect(withLock(path, async () => 1, { waitMs: 100 })).rejects.toBeInstanceOf(LockBusy);
    expect(await withLock(path, async () => "after", { waitMs: 5000 })).toBe("after");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(await holder.exited).toBe(0);
  });

  test("the lock is not removed when another holder has since taken it over", async () => {
    const path = lockPath();
    await withLock(path, async () => {
      writeFileSync(path, "99999999 someone-else\n"); // as if a takeover happened
    });
    expect(readFileSync(path, "utf8")).toBe("99999999 someone-else\n");
  });

  test("ten processes racing over a stale lock never hold it at the same time", async () => {
    const path = lockPath();
    const log = `${path}.log`;
    writeFileSync(path, `${await deadPid()} 2026-12-07T00:00:00.000Z\n`);
    const procs = Array.from({ length: 10 }, () => Bun.spawn([process.execPath, APPENDER, path, log], { stderr: "pipe" }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes).toEqual(Array(10).fill(0));
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines.length).toBe(20);
    for (let i = 0; i < lines.length; i += 2) {
      const pid = lines[i]!.split(" ")[1];
      expect([lines[i], lines[i + 1]]).toEqual([`in ${pid}`, `out ${pid}`]);
    }
    expect(existsSync(path)).toBe(false);
  }, 30_000);

});

describe("takeOver", () => {
  const DEAD = "1 dead\n";

  test("removes a lock that still holds the stale content it was given", () => {
    const path = lockPath();
    writeFileSync(path, DEAD);
    takeOver(path, DEAD);
    expect(existsSync(path)).toBe(false);
  });

  test("leaves a lock that a new holder has written since it was read", () => {
    const path = lockPath();
    const live = `${process.pid} live\n`;
    writeFileSync(path, live);
    takeOver(path, DEAD);
    expect(readFileSync(path, "utf8")).toBe(live);
  });

  test("does nothing while another process is mid-takeover, and clears an abandoned guard", () => {
    const path = lockPath();
    writeFileSync(path, DEAD);
    writeFileSync(`${path}.takeover`, "2\n");
    takeOver(path, DEAD);
    expect(existsSync(path)).toBe(true); // a fresh guard: someone else is handling it
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.takeover`, old, old);
    takeOver(path, DEAD); // an old guard is removed; the next try takes over
    expect(existsSync(`${path}.takeover`)).toBe(false);
    takeOver(path, DEAD);
    expect(existsSync(path)).toBe(false);
  });
});
