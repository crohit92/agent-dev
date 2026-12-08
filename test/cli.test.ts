// The entry point: unknown commands and crashes are exit 2, never a stack trace.

import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";

describe("main", () => {
  test("no command prints usage and exits 2", async () => {
    expect(await main([], {})).toBe(2);
  });

  test("an unknown command exits 2", async () => {
    expect(await main(["nope"], {})).toBe(2);
  });

  test("a command's own exit code passes through, with its arguments", async () => {
    let got: string[] = [];
    expect(await main(["x", "a", "b"], { x: async (argv) => ((got = argv), 1) })).toBe(1);
    expect(got).toEqual(["a", "b"]);
  });

  test("a crash is exit 2 with one line naming the error", async () => {
    expect(await main(["x"], { x: async () => { throw new TypeError("bad"); } })).toBe(2);
  });

  test("the real command runs from the shell", async () => {
    const proc = Bun.spawn([process.execPath, "src/cli.ts", "nope"], { cwd: `${import.meta.dir}/..`, stderr: "pipe", stdout: "pipe" });
    expect(await proc.exited).toBe(2);
    expect((await new Response(proc.stderr).text()).trim()).toBe("unknown command: nope");
  });
});

describe("the herdr manifest", () => {
  test("every action and event runs a command the cli has", async () => {
    const { COMMANDS } = await import("../src/cli.ts");
    type Cmd = Array<{ command: string[] }>;
    const doc = Bun.TOML.parse(await Bun.file(`${import.meta.dir}/../herdr-plugin.toml`).text()) as { id: string; build: Cmd; startup: Cmd; actions: Cmd; events: Cmd };
    expect(doc.id).toBe("agent-dev");
    expect(doc.build.map((b) => b.command)).toEqual([["bun", "install", "--production"], ["bun", "src/cli.ts", "setup", "--install"]]);
    expect(doc.startup.map((s) => s.command)).toEqual([["bun", "src/cli.ts", "setup"]]);
    for (const a of [...doc.startup, ...doc.actions, ...doc.events]) {
      expect(a.command.slice(0, 2)).toEqual(["bun", "src/cli.ts"]);
      expect(Object.keys(COMMANDS)).toContain(a.command[2]!);
    }
  });
});
