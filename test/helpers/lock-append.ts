// Test helper, run as its own process: under the lock at argv[2], append
// "in <pid>" then, after a pause, "out <pid>" to the log at argv[3].
import { appendFileSync } from "node:fs";
import { withLock } from "../../src/state/lock.ts";

const [path, log] = process.argv.slice(2);
await withLock(path!, async () => {
  appendFileSync(log!, `in ${process.pid}\n`);
  await Bun.sleep(15);
  appendFileSync(log!, `out ${process.pid}\n`);
}, { waitMs: 20_000 });
