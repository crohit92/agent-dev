#!/usr/bin/env bun
// One entry point for every agent-dev command. herdr actions, herdr events,
// the Claude Code hooks and the /agent-dev mod all run `bun src/cli.ts <command>`.
//
//   doctor                 is this machine ready to run workers?
//   config [--repo ID]     both config files merged, as JSON
//   queue [--repo ID]      what can start, what waits on a person; exit 0/1/2
//   merge-check REPO PR    one PR's merge gate state, as JSON; exit 0 mergeable
//
// Exit codes: 0 done, 1 done with nothing to do or a check failed, 2 the tool
// itself failed. An unexpected error is always 2, so a caller never reads a
// crash as "nothing to do", and nobody sees a stack trace.

import { load, repoById } from "./config/load.ts";
import { recordPointer, userConfigPath } from "./dirs.ts";
import { cmdDoctor } from "./doctor.ts";
import { cmdQueue, realQueueDeps } from "./engine/queue.ts";
import { cmdMergeCheck, realMergeCheckDeps } from "./prs/merge-gate.ts";

export type Command = (argv: string[]) => Promise<number>;

async function cmdConfig(argv: string[]): Promise<number> {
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

export const COMMANDS: Record<string, Command> = {
  doctor: cmdDoctor,
  config: cmdConfig,
  queue: async (argv) => cmdQueue(argv, await realQueueDeps()),
  "merge-check": async (argv) => cmdMergeCheck(argv, await realMergeCheckDeps()),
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
