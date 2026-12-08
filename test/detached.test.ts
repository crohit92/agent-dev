// A detached child outlives the hook or event that starts it, runs from the
// folder it is given, and writes its output to a log.

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDevArgv, detached } from "../src/util/detached.ts";

test("runs in the given folder, logs its output, and does not hold the caller", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-dev-detached-"));
  const t0 = Date.now();
  const script = "await Bun.sleep(300); require('fs').writeFileSync('marker', process.cwd()); console.log('hello from child')";
  const pid = detached([process.execPath, "-e", script], join(dir, "x.log"), dir);
  expect(pid).toBeGreaterThan(0);
  expect(Date.now() - t0).toBeLessThan(250); // returned before the child finished
  for (let i = 0; i < 100 && !existsSync(join(dir, "marker")); i++) await Bun.sleep(50);
  await Bun.sleep(200);
  expect(readFileSync(join(dir, "marker"), "utf8").toLowerCase()).toBe(realpathSync.native(dir).toLowerCase());
  expect(readFileSync(join(dir, "x.log"), "utf8")).toContain("hello from child");
});

test("agent-dev's own commands run as bun on this checkout's cli", () => {
  const argv = agentDevArgv(["sweep"]);
  expect(argv[0]).toBe(process.execPath);
  expect(argv[1]!.split("\\").join("/")).toEndWith("/src/cli.ts");
  expect(argv.slice(2)).toEqual(["sweep"]);
});
