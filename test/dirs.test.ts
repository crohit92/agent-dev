// Folder lookup: a set variable wins, else herdr names the config folder and a
// pointer file names the state folder.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../src/config/load.ts";
import { configDir, recordPointer, stateDir, userConfigPath } from "../src/dirs.ts";
import type { Runner } from "../src/util/run.ts";

const noHerdr: Runner = async (argv) => {
  throw new Error(`herdr must not run: ${argv.join(" ")}`);
};
const herdrSays = (stdout: string, code = 0): Runner & { calls: string[][] } => {
  const calls: string[][] = [];
  const r = (async (argv: string[]) => {
    calls.push(argv);
    return { code, stdout, stderr: code ? "boom" : "" };
  }) as Runner & { calls: string[][] };
  r.calls = calls;
  return r;
};

function dirs() {
  const base = mkdtempSync(join(tmpdir(), "agent-dev-dirs-"));
  return { cfg: join(base, "cfg"), state: join(base, "state") };
}

describe("resolve", () => {
  test("a set config variable wins and herdr never runs", async () => {
    const { cfg } = dirs();
    expect(await configDir({ HERDR_PLUGIN_CONFIG_DIR: cfg }, noHerdr)).toBe(cfg);
  });

  test("with it unset, herdr names the folder and its output is trimmed", async () => {
    const { cfg } = dirs();
    const herdr = herdrSays(`${cfg}\r\n`);
    expect(await configDir({}, herdr)).toBe(cfg);
    expect(herdr.calls).toEqual([["herdr", "plugin", "config-dir", "agent-dev"]]);
    expect(await userConfigPath({}, herdrSays(cfg))).toBe(join(cfg, "user.toml"));
  });

  test("herdr failing, exiting non-zero or printing nothing is a config error", async () => {
    for (const r of [noHerdr, herdrSays("", 1), herdrSays("  \n")]) {
      await expect(configDir({}, r)).rejects.toBeInstanceOf(ConfigError);
    }
  });

  test("a set state variable wins", async () => {
    const { state } = dirs();
    expect(await stateDir({ HERDR_PLUGIN_STATE_DIR: state }, noHerdr)).toBe(state);
  });

  test("with it unset, the pointer in the config folder names it", async () => {
    const { cfg, state } = dirs();
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "state-dir.txt"), `${state}\n`);
    expect(await stateDir({ HERDR_PLUGIN_CONFIG_DIR: cfg }, noHerdr)).toBe(state);
  });

  test("a missing pointer: herdr runs setup, which records it, and the wait ends there", async () => {
    const { cfg, state } = dirs();
    mkdirSync(cfg, { recursive: true });
    const calls: string[][] = [];
    const herdr: Runner = async (argv) => {
      calls.push(argv);
      return { code: 0, stdout: "{}", stderr: "" };
    };
    let waits = 0;
    const wait = async () => {
      if (++waits === 3) writeFileSync(join(cfg, "state-dir.txt"), state);
    };
    expect(await stateDir({ HERDR_PLUGIN_CONFIG_DIR: cfg }, herdr, wait)).toBe(state);
    expect(calls).toEqual([["herdr", "plugin", "action", "invoke", "setup", "--plugin", "agent-dev"]]);
    expect(waits).toBe(3);
  });

  test("a pointer still missing after herdr ran setup says how to record it", async () => {
    const { cfg } = dirs();
    let waits = 0;
    await expect(stateDir({ HERDR_PLUGIN_CONFIG_DIR: cfg }, herdrSays("{}"), async () => void waits++)).rejects.toThrow(
      "herdr plugin action invoke setup --plugin agent-dev",
    );
    expect(waits).toBe(40);
  });

  test("with no herdr to ask, a missing pointer fails at once, saying how to record it", async () => {
    const { cfg } = dirs();
    let waits = 0;
    for (const r of [noHerdr, herdrSays("", 1)]) {
      await expect(stateDir({ HERDR_PLUGIN_CONFIG_DIR: cfg }, r, async () => void waits++)).rejects.toThrow(
        "herdr plugin action invoke setup --plugin agent-dev",
      );
    }
    expect(waits).toBe(0);
  });
});

describe("pointer", () => {
  test("both variables set write the pointer, and no temp file is left", () => {
    const { cfg, state } = dirs();
    recordPointer({ HERDR_PLUGIN_CONFIG_DIR: cfg, HERDR_PLUGIN_STATE_DIR: state });
    expect(readFileSync(join(cfg, "state-dir.txt"), "utf8")).toBe(state);
    expect(readdirSync(cfg)).toEqual(["state-dir.txt"]);
  });

  test("either variable unset writes nothing", () => {
    const { cfg, state } = dirs();
    recordPointer({ HERDR_PLUGIN_CONFIG_DIR: cfg });
    recordPointer({ HERDR_PLUGIN_STATE_DIR: state });
    expect(existsSync(cfg)).toBe(false);
  });

  test("changed content is replaced", () => {
    const { cfg, state } = dirs();
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "state-dir.txt"), "old");
    recordPointer({ HERDR_PLUGIN_CONFIG_DIR: cfg, HERDR_PLUGIN_STATE_DIR: state });
    expect(readFileSync(join(cfg, "state-dir.txt"), "utf8")).toBe(state);
  });

  test("a write error is one warning line and never throws", () => {
    const { cfg, state } = dirs();
    mkdirSync(cfg, { recursive: true });
    mkdirSync(join(cfg, "state-dir.txt")); // a folder where the file should be: the rename fails
    const lines: string[] = [];
    recordPointer({ HERDR_PLUGIN_CONFIG_DIR: cfg, HERDR_PLUGIN_STATE_DIR: state }, (l) => lines.push(l));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("could not record the state folder");
    expect(readdirSync(cfg)).toEqual(["state-dir.txt"]); // temp cleaned up
  });
});
