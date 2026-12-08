// Where agent-dev's config and state folders are, for every way it is started.
//
// herdr sets HERDR_PLUGIN_CONFIG_DIR and HERDR_PLUGIN_STATE_DIR only for its
// actions and events. A plain shell in a pane has neither, so:
//   * a set variable always wins;
//   * the config folder falls back to `herdr plugin config-dir agent-dev`;
//   * the state folder falls back to state-dir.txt in the config folder,
//     which every run that has both variables keeps current.
// No herdr command prints the state folder, hence the pointer file.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "./config/load.ts";
import { run, type Runner } from "./util/run.ts";

export const PLUGIN_ID = "agent-dev";
export const POINTER = "state-dir.txt";
export const USER_FILE = "user.toml";
export const RECORD_ACTION = ["herdr", "plugin", "action", "invoke", "setup", "--plugin", PLUGIN_ID];
export const RECORD_HINT = `run \`${RECORD_ACTION.join(" ")}\` once to record it`;

type Env = Record<string, string | undefined>;

export async function configDir(env: Env = process.env, runner: Runner = run): Promise<string> {
  const set = env.HERDR_PLUGIN_CONFIG_DIR;
  if (set) return set;
  let out = "";
  try {
    const res = await runner(["herdr", "plugin", "config-dir", PLUGIN_ID], { timeoutMs: 30_000 });
    if (res.code !== 0) throw new Error(`exited ${res.code}: ${res.stderr.trim()}`);
    out = res.stdout.trim();
  } catch (err) {
    throw new ConfigError(`HERDR_PLUGIN_CONFIG_DIR is unset and herdr could not name it: ${(err as Error).message}`);
  }
  if (!out) throw new ConfigError(`HERDR_PLUGIN_CONFIG_DIR is unset and \`herdr plugin config-dir ${PLUGIN_ID}\` printed nothing`);
  return out;
}

function readPointer(pointer: string): string {
  try {
    return readFileSync(pointer, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new ConfigError(`HERDR_PLUGIN_STATE_DIR is unset and ${pointer} is unreadable: ${(err as Error).message}`);
  }
}

/** With no pointer yet, herdr is asked to run setup, which records it; `invoke` only starts it, so this waits up to 10s. */
export async function stateDir(env: Env = process.env, runner: Runner = run, wait: (ms: number) => Promise<unknown> = Bun.sleep): Promise<string> {
  const set = env.HERDR_PLUGIN_STATE_DIR;
  if (set) return set;
  const pointer = join(await configDir(env, runner), POINTER);
  let recorded = readPointer(pointer);
  if (recorded) return recorded;
  let started = false;
  try {
    started = (await runner(RECORD_ACTION, { timeoutMs: 30_000 })).code === 0;
  } catch {
    started = false; // no herdr server to ask: the error below says what to run
  }
  for (let i = 0; started && !recorded && i < 40; i++) {
    await wait(250);
    recorded = readPointer(pointer);
  }
  if (!recorded) throw new ConfigError(`HERDR_PLUGIN_STATE_DIR is unset and ${pointer} is missing: ${RECORD_HINT}`);
  return recorded;
}

export async function userConfigPath(env: Env = process.env, runner: Runner = run): Promise<string> {
  return join(await configDir(env, runner), USER_FILE);
}

/** Keeps state-dir.txt current. Never fails the run: a write error is one line on stderr. */
export function recordPointer(env: Env = process.env, warn: (line: string) => void = console.error): void {
  const state = env.HERDR_PLUGIN_STATE_DIR;
  const cfg = env.HERDR_PLUGIN_CONFIG_DIR;
  if (!state || !cfg) return;
  const pointer = join(cfg, POINTER);
  // A temp name per process: events fire at the same time, and a shared one
  // would let one writer rename another's half-written file.
  const tmp = `${pointer}.${process.pid}.tmp`;
  try {
    try {
      if (readFileSync(pointer, "utf8") === state) return;
    } catch {
      // missing: write it
    }
    mkdirSync(cfg, { recursive: true });
    writeFileSync(tmp, state, "utf8");
    renameSync(tmp, pointer);
  } catch (err) {
    rmSync(tmp, { force: true });
    warn(`agent-dev: could not record the state folder in ${pointer}: ${(err as Error).message}`);
  }
}
