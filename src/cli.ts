#!/usr/bin/env bun
// One entry point for every agent-dev command. herdr actions, herdr events,
// the Claude Code hooks and the /agent-dev mod all run `bun src/cli.ts <command>`.
//
//   doctor                 is this machine ready to run workers?
//   config [--repo ID]     both config files merged, as JSON
//   queue [--repo ID]      what can start, what waits on a person; exit 0/1/2
//   merge-check REPO PR    one PR's merge gate state, as JSON; exit 0 mergeable
//   hook EVENT             a Claude Code hook: JSON in on stdin, JSON out
//   work, sweep, status, board, pause, resume, seats, start, reap, release,
//   reconcile, decisions, answer, check-board   the engine (README has each one)
//   setup                  once per machine: tools, the /agent-dev link, user.toml
//   init --path DIR ...    once per repo: its [[repo]] entry and a starter .agent-dev.toml
//
// Exit codes: 0 done, 1 done with nothing to do or a check failed, 2 the tool
// itself failed. An unexpected error is always 2, so a caller never reads a
// crash as "nothing to do", and nobody sees a stack trace.
//
// Each command loads its own modules when it runs: hooks fire on every tool
// call, so they must not pay for loading the whole engine.

import { recordPointer } from "./dirs.ts";

export type Command = (argv: string[]) => Promise<number>;

async function cmdConfig(argv: string[]): Promise<number> {
  const { load, repoById } = await import("./config/load.ts");
  const { userConfigPath } = await import("./dirs.ts");
  let id: string | undefined;
  if (argv.length === 2 && argv[0] === "--repo") id = argv[1];
  else if (argv.length) {
    console.error("usage: agent-dev config [--repo ID]");
    return 2;
  }
  const repos = load(await userConfigPath());
  console.log(JSON.stringify(id ? repoById(repos, id) : repos, null, 2));
  return 0;
}

const engine =
  (name: string): Command =>
  async (argv) =>
    (await import("./engine/commands.ts")).ENGINE_COMMANDS[name]!(argv);
const ENGINE = ["work", "sweep", "status", "board", "pause", "resume", "seats", "start", "reap", "release", "reconcile", "decisions", "answer", "check-board"];

export const COMMANDS: Record<string, Command> = {
  ...Object.fromEntries(ENGINE.map((n) => [n, engine(n)])),
  doctor: async (argv) => (await import("./doctor.ts")).cmdDoctor(argv),
  config: cmdConfig,
  queue: async (argv) => {
    const q = await import("./engine/queue.ts");
    return q.cmdQueue(argv, await q.realQueueDeps());
  },
  "merge-check": async (argv) => {
    const m = await import("./prs/merge-gate.ts");
    return m.cmdMergeCheck(argv, await m.realMergeCheckDeps());
  },
  setup: async (argv) => {
    const install = argv[0] === "--install";
    if (argv.length > (install ? 1 : 0)) {
      console.error("usage: agent-dev setup [--install]");
      return 2;
    }
    const [{ cmdDoctor }, s, { userConfigPath }, { join }] = await Promise.all([import("./doctor.ts"), import("./setup.ts"), import("./dirs.ts"), import("node:path")]);
    const tools = await cmdDoctor([]);
    const linked = s.linkMod(join(import.meta.dir, "..", "mod"), join(s.skillsHome(), "agent-dev"));
    console.log(linked);
    try {
      console.log(s.writeUserConfig(await userConfigPath()));
    } catch (err) {
      if (!install) throw err;
      console.log(`skipped  user.toml: ${(err as Error).message}; the next herdr start writes it`);
    }
    // --install is herdr's build step: a failure there cancels the install, and a tool
    // signed in later is caught by doctor at the next start. So it only reports.
    if (install) return 0;
    return tools === 0 && !linked.startsWith("skipped") ? 0 : 1;
  },
  init: async (argv) => {
    const [s, { userConfigPath }] = await Promise.all([import("./setup.ts"), import("./dirs.ts")]);
    try {
      return await s.initRepo(s.parseInitArgs(argv), await userConfigPath(), console.log);
    } catch (err) {
      console.error((err as Error).message);
      return 2;
    }
  },
  hook: async (argv) => {
    const [{ cmdHook }, { realHookDeps }] = await Promise.all([import("./hooks/index.ts"), import("./hooks/deps.ts")]);
    const out = (s: string) => void process.stdout.write(`${s}\n`);
    return cmdHook(argv, await Bun.stdin.text(), realHookDeps(), out, console.error);
  },
};

function usage(): void {
  console.log("usage: bun src/cli.ts <command> [args]\n\ncommands:");
  for (const name of Object.keys(COMMANDS).sort()) console.log(`  ${name}`);
}

export async function main(argv: string[], commands: Record<string, Command> = COMMANDS): Promise<number> {
  const [name, ...rest] = argv;
  if (!name) {
    usage();
    return 2;
  }
  const handler = commands[name];
  if (!handler) {
    console.error(`unknown command: ${name}`);
    return 2;
  }
  recordPointer();
  try {
    return await handler(rest);
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    console.error(`${e.name}: ${e.message}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
