// The program runner: output as UTF-8, a time limit, clear errors, and az's
// Windows shim bypassed.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandFailed, launcher, run, runJson, runOk, RunError, type Runner } from "../src/util/run.ts";

const bun = process.execPath;

describe("run", () => {
  test("returns exit code and output, and closes stdin", async () => {
    const res = await run([bun, "-e", "const t = await Bun.stdin.text(); console.log('é' + t.length); process.exit(4)"]);
    expect(res.code).toBe(4);
    expect(res.stdout.trim()).toBe("é0");
  });

  test("a program that is not installed is a RunError naming it", async () => {
    await expect(run(["agent-dev-no-such-tool-xyz"])).rejects.toThrow(/agent-dev-no-such-tool-xyz/);
  });

  test("a program that runs too long is killed and named", async () => {
    const t0 = Date.now();
    await expect(run([bun, "-e", "await Bun.sleep(10000)"], { timeoutMs: 300 })).rejects.toThrow(/timed out after 0.3s/);
    await Bun.sleep(0);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  test("runs in the given folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-dev-run-"));
    const res = await run([bun, "-e", "console.log(process.cwd())"], { cwd: dir });
    expect(res.stdout.trim().toLowerCase()).toBe(realpathSync.native(dir).toLowerCase());
  });
});

describe("runOk and runJson", () => {
  const fake = (code: number, stdout: string, stderr = ""): Runner => async () => ({ code, stdout, stderr });

  test("a non-zero exit is CommandFailed with the command and its message", async () => {
    const err = await runOk(["az", "boards", "query", "--wiql", "x"], {}, fake(1, "", "  ERROR: denied \n")).catch((e) => e);
    expect(err).toBeInstanceOf(CommandFailed);
    expect(err.message).toBe("az boards query exited 1: ERROR: denied");
    expect(err.code).toBe(1);
  });

  test("JSON is parsed, and non-JSON is a RunError", async () => {
    expect(await runJson(["gh", "api"], {}, fake(0, '{"a":1}'))).toEqual({ a: 1 });
    await expect(runJson(["gh", "api"], {}, fake(0, "<html>"))).rejects.toBeInstanceOf(RunError);
  });
});

describe("launcher", () => {
  function azInstall(withPython: boolean): string {
    const root = mkdtempSync(join(tmpdir(), "agent-dev-az-"));
    mkdirSync(join(root, "wbin"));
    writeFileSync(join(root, "wbin", "az.cmd"), "");
    if (withPython) writeFileSync(join(root, "python.exe"), "");
    return root;
  }

  test("az.cmd with its python one folder up runs that python directly, in UTF-8", () => {
    const root = azInstall(true);
    expect(launcher("az", () => join(root, "wbin", "az.cmd"))).toEqual([join(root, "python.exe"), "-X", "utf8", "-IBm", "azure.cli"]);
  });

  test("az.cmd with no python beside it, or any other tool, runs as found", () => {
    const root = azInstall(false);
    expect(launcher("az", () => join(root, "wbin", "az.cmd"))).toEqual([join(root, "wbin", "az.cmd")]);
    expect(launcher("git", () => "C:/Git/cmd/git.exe")).toEqual(["C:/Git/cmd/git.exe"]);
  });

  test("a tool that is not found keeps its bare name, so spawning it fails clearly", () => {
    expect(launcher("nope", () => null)).toEqual(["nope"]);
  });
});
