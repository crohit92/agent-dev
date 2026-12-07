// Everything the engine reaches outside itself, in one place. The commands
// build the real one; tests build one from fakes, with real git and real files.

import { join } from "node:path";
import { boardFor } from "../boards/registry.ts";
import type { BoardSource } from "../boards/types.ts";
import type { Source } from "../config/schema.ts";
import { stateDir as findStateDir } from "../dirs.ts";
import { GitHubPrs } from "../prs/github.ts";
import type { PrHost } from "../prs/types.ts";
import { State } from "../state/slots.ts";
import { HerdrTerminal } from "../terminal/herdr.ts";
import { agentDevArgv, detached } from "../util/detached.ts";
import { GIT_TIMEOUT_MS, run } from "../util/run.ts";

/** What the engine asks of herdr. HerdrTerminal is the real one. */
export interface Terminal {
  workspaceIds(): Promise<Set<string>>;
  paneIds(): Promise<Set<string>>;
  createWorkspace(label: string, cwd: string): Promise<[string, string | null]>;
  placePane(workspace: string, cwd: string, workers: Set<string>, rootPane?: string | null): Promise<string>;
  startAgent(name: string, pane: string, args: string[]): Promise<void>;
  renamePane(pane: string, label: string): Promise<void>;
  promptAgent(name: string, text: string): Promise<void>;
  closePane(pane: string): Promise<void>;
  waitPaneGone(pane: string, timeoutMs?: number): Promise<boolean>;
  reportMetadata(workspace: string, tokens: Record<string, string>): Promise<void>;
}

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

export interface Env {
  state: State;
  term: Terminal;
  prs: PrHost;
  boardFor: (src: Source) => BoardSource;
  git: (cwd: string, args: string[]) => Promise<GitResult>;
  /** Starts `agent-dev <args>` detached in the state folder, logging to `<state>/<log>`. */
  spawn: (args: string[], log: string) => void;
  /** One line on stderr: a failure or a warning. */
  log: (line: string) => void;
  /** One line on stdout: what a command did. */
  say: (line: string) => void;
  now: () => Date;
  /** The folders a worker's hooks need, written into its slot file. */
  dirs: { state: string; config: string };
  /** agent-dev's own checkout: skills, the settings template, cli.ts. */
  root: string;
}

export const ROOT = join(import.meta.dir, "..", "..");

export async function git(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const res = await run(["git", ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, label: 3 });
    return { ok: res.code === 0, out: res.stdout, err: res.stderr.trim() };
  } catch (err) {
    return { ok: false, out: "", err: (err as Error).message };
  }
}

export async function realEnv(): Promise<Env> {
  const { configDir } = await import("../dirs.ts");
  const stateDir = await findStateDir();
  const state = new State(stateDir);
  return {
    state,
    term: new HerdrTerminal(),
    prs: new GitHubPrs(),
    boardFor,
    git,
    spawn: (args, log) => void detached(agentDevArgv(args), join(stateDir, log), stateDir),
    log: (l) => console.error(l),
    say: (l) => console.log(l),
    now: () => new Date(),
    dirs: { state: stateDir, config: await configDir() },
    root: ROOT,
  };
}
