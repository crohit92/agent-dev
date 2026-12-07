// Test helper, run as its own process: take the lock at argv[2], print
// "locked", hold it for argv[3] ms, then let go.
import { withLock } from "../../src/state/lock.ts";

const [path, ms] = process.argv.slice(2);
await withLock(path!, async () => {
  console.log("locked");
  await Bun.sleep(Number(ms));
});
