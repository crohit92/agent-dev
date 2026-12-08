// The engine's commands. Each `...With` takes its collaborators, so tests run
// it over fakes; the plain `cmd...` builds the real ones.

import { boardFor } from "../boards/registry.ts";
import { ConfigError, load } from "../config/load.ts";
import type { RepoConfig } from "../config/schema.ts";
import { selectRepos } from "../config/select.ts";
import { userConfigPath } from "../dirs.ts";
import { WorkBusy } from "../state/lock.ts";
import { WORK_LOCK_WAIT_MS } from "../state/slots.ts";
import { cmdCheckBoard } from "./check-board.ts";
import { answer, collectDecisions } from "./decisions.ts";
import { realEnv, type Env } from "./env.ts";
import { cmdPause, cmdResume, cmdSeats, cmdStart, runWork, sweep, type WorkHooks } from "./lifecycle.ts";
import { buildQueue, type Queue } from "./queue.ts";
import { cmdReap, cmdRelease } from "./reap.ts";
import { cmdReconcile } from "./reconcile.ts";
import { badges, boardRows, render } from "./report.ts";

export interface CommandDeps {
  env: Env;
  loadRepos: () => RepoConfig[];
  buildQueue: (repos: RepoConfig[]) => Promise<Queue>;
  /** The promoting agent's step, when it is wired in (engine/promote.ts). */
  workHooks?: (env: Env, repo: RepoConfig) => WorkHooks;
}

const EMPTY: Queue = { eligible: [], decisions: [], toReview: [] };

function pick(d: CommandDeps, argv: string[]): { repos: RepoConfig[]; rest: string[] } {
  return selectRepos(d.loadRepos(), argv);
}

/** `work [--repo ID | --path DIR]`: 2 on any failure, 1 when nothing moved, else 0. */
export async function cmdWorkWith(d: CommandDeps, argv: string[], lockWaitMs = WORK_LOCK_WAIT_MS): Promise<number> {
  const { env } = d;
  let repos: RepoConfig[];
  try {
    ({ repos } = pick(d, argv));
  } catch (err) {
    env.log(`work failed before dispatch: ${(err as Error).message}`);
    return 2;
  }
  if (repos.length !== 1) {
    env.log(`work drives one repo: pass --repo <id> (${repos.map((r) => r.id).join(", ")}), or --path with a folder in its checkout`);
    return 2;
  }
  const id = repos[0]!.id;
  try {
    // One run per repo: a refill a reap started waits for the timer's run, or the other way round.
    return await env.state.workLock(
      id,
      async () => {
        const seated = env.state.withSeats(repos);
        const repo = seated[0]!;
        // Paused, or no `start` recorded a workspace: read no board and claim nothing; work in flight still lands.
        const paused = env.state.paused(id);
        const homeless = paused === null && env.state.workspace(id) === null;
        const q = paused !== null || homeless ? EMPTY : await d.buildQueue(seated);
        const c = await runWork(env, seated, q, !paused && !homeless && d.workHooks ? d.workHooks(env, repo) : {});
        if (paused !== null) env.say(`${id} paused (${paused}): no new items or reviews claimed; \`/agent-dev resume\` resumes`);
        else if (homeless) env.say(`${id}: no herdr workspace recorded for new workers, so none claimed; run \`/agent-dev start\` in a Claude Code session in ${repo.path}`);
        env.say(`${id}: dispatched ${c.dispatched}, prompted ${c.prompted}, swept ${c.swept}, merged ${c.merged}, failed ${c.failed}, promoted ${c.promoted}`);
        if (c.failed) return 2;
        return c.dispatched || c.prompted || c.swept || c.merged || c.promoted ? 0 : 1;
      },
      lockWaitMs,
    );
  } catch (err) {
    if (err instanceof WorkBusy) {
      env.say(`${id}: ${err.message}; this run moved nothing`);
      return 1;
    }
    env.log(`work failed before dispatch: ${(err as Error).message}`);
    return 2;
  }
}

/** `sweep [--force]`: 0 swept something, 1 nothing, 2 a step failed. */
export async function cmdSweepWith(d: CommandDeps, argv: string[]): Promise<number> {
  const force = argv.length === 1 && argv[0] === "--force";
  if (argv.length && !force) {
    d.env.log("usage: agent-dev sweep [--force]");
    return 2;
  }
  const [swept, failed] = await sweep(d.env, d.loadRepos(), { force });
  d.env.say(`swept ${swept}, failed ${failed}`);
  return failed ? 2 : swept ? 0 : 1;
}

/** `status`: the report, and each repo's badges on its recorded workspace. */
export async function cmdStatusWith(d: CommandDeps, argv: string[]): Promise<number> {
  const { env } = d;
  let rows = await env.state.table().load();
  let repos: RepoConfig[];
  let q: Queue;
  try {
    repos = env.state.withSeats(pick(d, argv).repos);
    q = await d.buildQueue(repos);
  } catch (err) {
    env.say(render(rows, EMPTY, null, null, []));
    env.log(`(queue unavailable: ${(err as Error).message})`);
    return 2;
  }
  const ids = new Set(repos.map((r) => r.id));
  rows = rows.filter((s) => ids.has(s.repo));
  const pending = await collectDecisions(env, repos, q);
  let open: Set<string> | null = null;
  let live: Set<string> | null = null;
  try {
    [open, live] = [await env.term.workspaceIds(), await env.term.paneIds()];
  } catch (err) {
    env.log(`(herdr unavailable, panes and badges skipped: ${(err as Error).message})`);
  }
  const paused: Record<string, string> = {};
  for (const r of repos) {
    const n = env.state.paused(r.id);
    if (n !== null) paused[r.id] = n;
  }
  env.say(render(rows, q, repos, live, pending, paused, env.now()));
  for (const r of open ? repos : []) {
    const ws = env.state.workspace(r.id);
    if (!ws || !open!.has(ws)) {
      env.log(`${r.id}: no open herdr workspace recorded (\`/agent-dev start\` records one); badge skipped`);
      continue;
    }
    try {
      await env.term.reportMetadata(ws, badges(rows, r, pending.filter((p) => p.repo === r.id).length));
    } catch (err) {
      env.log(`(badge update failed for ${r.id} in ${ws}: ${(err as Error).message})`);
    }
  }
  return 0;
}

/** `board`: the dashboard's JSON, from local files only. No network, no herdr. */
export async function cmdBoardWith(d: CommandDeps, argv: string[]): Promise<number> {
  const repos = d.env.state.withSeats(pick(d, argv).repos);
  const table = d.env.state.table();
  d.env.say(JSON.stringify({ table: table.path, ...boardRows(await table.load(), repos) }));
  return 0;
}

export async function cmdDecisionsWith(d: CommandDeps, argv: string[]): Promise<number> {
  const { repos } = pick(d, argv);
  const out = await collectDecisions(d.env, repos, await d.buildQueue(repos));
  d.env.say(JSON.stringify(out, null, 1));
  return out.length ? 0 : 1;
}

export async function cmdAnswerWith(d: CommandDeps, argv: string[]): Promise<number> {
  if (argv.length < 3) {
    d.env.log("usage: agent-dev answer <repo-id> <id> <text...>");
    return 2;
  }
  const result = await answer(d.env, d.loadRepos(), argv[0]!, argv[1]!, argv.slice(2).join(" "));
  d.env.say(`${argv[0]} ${argv[1]}: ${result}`);
  return 0;
}

// ---------------------------------------------------------------- the real ones

async function realDeps(): Promise<CommandDeps> {
  const env = await realEnv();
  const path = await userConfigPath();
  const { promoteHooks } = await import("./promote.ts");
  return {
    env,
    loadRepos: () => load(path),
    buildQueue: (repos) => buildQueue(repos, { boardFor, reviews: async (r) => (r.review ? env.prs.reviewQueue(r.review, r.id) : []) }),
    workHooks: promoteHooks,
  };
}

type Cmd = (argv: string[]) => Promise<number>;
const real =
  (fn: (d: CommandDeps, argv: string[]) => Promise<number>): Cmd =>
  async (argv) =>
    fn(await realDeps(), argv);
const scoped =
  (fn: (env: Env, repos: RepoConfig[], rest: string[]) => Promise<number>): Cmd =>
  async (argv) => {
    const d = await realDeps();
    const { repos, rest } = pick(d, argv);
    return fn(d.env, repos, rest);
  };

export const ENGINE_COMMANDS: Record<string, Cmd> = {
  work: real(cmdWorkWith),
  sweep: real(cmdSweepWith),
  status: real(cmdStatusWith),
  board: real(cmdBoardWith),
  decisions: real(cmdDecisionsWith),
  answer: real(cmdAnswerWith),
  pause: scoped(cmdPause),
  resume: scoped(cmdResume),
  seats: scoped(cmdSeats),
  "check-board": scoped(cmdCheckBoard),
  start: async (argv) => {
    const d = await realDeps();
    let picked;
    try {
      picked = pick(d, argv);
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      d.env.log(err.message); // the dashboard's reply is this line: say it plainly
      return 2;
    }
    return cmdStart(d.env, picked.repos, picked.rest, d.loadRepos(), process.env);
  },
  reconcile: async (argv) => {
    const d = await realDeps();
    return cmdReconcile(d.env, d.loadRepos(), argv);
  },
  release: async (argv) => cmdRelease((await realDeps()).env, argv),
  reap: async () => {
    const d = await realDeps();
    let repos: RepoConfig[] | null = null;
    try {
      repos = d.loadRepos();
    } catch (err) {
      d.env.log(`reap: config unavailable, final outcomes will wait for a sweep: ${(err as Error).message}`);
    }
    return cmdReap(d.env, repos, process.env.HERDR_PLUGIN_EVENT_JSON ?? "");
  },
};
