// The promoting agent. When a person turns it on ([repo.pick] agent = true),
// a work run that finds a free seat and no ready item moves ONE not-ready
// item to ready, then claims it and starts its worker in the same run.
//
// The tool decides which items CAN be promoted (eligibleWhy). A short,
// hidden Claude session with no tools picks among them, within the project's
// order. The tool checks the pick; a pick that fails twice, or an agent that
// fails, is replaced by the order itself. The tool makes every board change.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaimLost, hasTag, inStage, typeOf, type Job } from "../boards/types.ts";
import type { RepoConfig, Source } from "../config/schema.ts";
import { run } from "../util/run.ts";
import { ACTIVE, ISSUE } from "../state/slots.ts";
import { dispatchOne, home } from "./dispatch.ts";
import type { Env } from "./env.ts";
import type { Counts, WorkHooks } from "./lifecycle.ts";
import { rank, type Queue } from "./queue.ts";

const MAX_FACTS = 50; // keeps the prompt well inside a Windows command line
const AGENT_TIMEOUT_MS = 180_000;

/** Asks the agent; returns its reply text. Tests pass a fake. */
export type AskAgent = (prompt: string, repo: RepoConfig, env: Env) => Promise<string>;

type States = Map<string, { type: string; state: string }>;

/** A predecessor is finished only in its type's done stage on the board. An unlisted type counts when its state is a listed type's done state. */
function isDone(repo: RepoConfig, info: { type: string; state: string } | undefined): boolean {
  if (!info) return false; // unreadable or deleted: never assumed done
  const t = typeOf(repo, info.type);
  if (t) return inStage(t.done, info.state, []);
  return repo.types.some((x) => x.done.state === info.state);
}

/** Why `job` cannot be promoted, or "" when it can. */
export function eligibleWhy(repo: RepoConfig, src: Source, job: Job, states: States): string {
  const t = typeOf(repo, job.type);
  if (!t || !t.not_ready) return `${job.id} is a '${job.type}', not a listed type with a not-ready stage`;
  if (!inStage(t.not_ready, job.state, job.tags)) return `${job.id} is '${job.state}', not in its not-ready stage`;
  if (!hasTag(job.tags, repo.pick.ready_tag)) return `${job.id} has no '${repo.pick.ready_tag}' tag`;
  const hold = repo.pick.hold_tags.find((h) => hasTag(job.tags, h));
  if (hold) return `${job.id} is held by '${hold}'`;
  if (src.tag && !hasTag(job.tags, src.tag)) return `${job.id} has no '${src.tag}' tag`;
  const waiting = job.predecessors.filter((p) => !isDone(repo, states.get(p)));
  if (waiting.length) return `${job.id} waits on ${waiting.join(", ")}`;
  return "";
}

/** Every promotion candidate across the repo's boards, each passing every check. */
export async function candidates(env: Env, repo: RepoConfig): Promise<Job[]> {
  const out: Job[] = [];
  for (const src of repo.source) {
    const board = env.boardFor(src);
    const jobs = await board.fetchNotReady(repo, src);
    const preds = [...new Set(jobs.flatMap((j) => j.predecessors))];
    const states = preds.length ? await board.states(src, preds) : new Map();
    for (const j of jobs) if (!eligibleWhy(repo, src, j, states)) out.push(j);
  }
  return out;
}

/** The project's order: release date (when on), lower priority, most direct successors, lower id. */
export function ruleOrder(repo: RepoConfig, jobs: Job[]): Job[] {
  const date = (j: Job) => (j.releaseDate ? Date.parse(j.releaseDate) : Number.NaN);
  const idNum = (j: Job) => (/^\d+$/.test(j.id) ? Number(j.id) : Number.MAX_SAFE_INTEGER);
  return [...jobs].sort((a, b) => {
    if (repo.pick.release_date_first) {
      const [x, y] = [date(a), date(b)];
      const [hx, hy] = [Number.isFinite(x), Number.isFinite(y)];
      if (hx !== hy) return hx ? -1 : 1;
      if (hx && x !== y) return x - y;
    }
    const [ra, rb] = [rank(repo, a), rank(repo, b)];
    if (ra[0] !== rb[0] || ra[1] !== rb[1]) return ra[0] - rb[0] || ra[1] - rb[1];
    if (a.successors.length !== b.successors.length) return b.successors.length - a.successors.length;
    return idNum(a) - idNum(b) || a.id.localeCompare(b.id);
  });
}

function why(repo: RepoConfig, j: Job, ref: (id: string) => string): string {
  const parts: string[] = [];
  if (repo.pick.release_date_first && j.releaseDate) parts.push(`release ${j.releaseDate.slice(0, 10)}`);
  if (j.priority) parts.push(`priority ${j.priority}`);
  if (j.successors.length) parts.push(`unblocks ${j.successors.map(ref).join(", ")}`);
  return parts.join(", ") || "next by id";
}

/** The hidden one-shot session: no tools, no saved session, no project MCP servers. */
export function agentArgv(repo: RepoConfig, prompt: string): string[] {
  return ["claude", "-p", prompt, "--model", repo.pick.agent_model, "--output-format", "text", "--tools", "", "--no-session-persistence", "--strict-mcp-config"];
}

export const realAsk: AskAgent = async (prompt, repo, env) => {
  const dir = join(env.dirs.state, `promote-${repo.id}`);
  const res = await run(agentArgv(repo, prompt), { cwd: dir, timeoutMs: AGENT_TIMEOUT_MS, label: 2 });
  if (res.code !== 0) throw new Error(`claude exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
  return res.stdout;
};

/** The {id, reason} object in the agent's reply, or null. */
export function parsePick(reply: string): { id: string; reason: string } | null {
  for (const m of reply.matchAll(/\{[^{}]*\}/g)) {
    try {
      const doc = JSON.parse(m[0]);
      if ((typeof doc.id === "string" || typeof doc.id === "number") && String(doc.id).trim()) {
        return { id: String(doc.id).trim(), reason: String(doc.reason ?? "").trim() };
      }
    } catch {
      // not this one
    }
  }
  return null;
}

function facts(repo: RepoConfig, ordered: Job[]) {
  return {
    releaseDateFirst: repo.pick.release_date_first,
    priorityField: repo.pick.priority_field,
    candidates: ordered.slice(0, MAX_FACTS).map((j) => ({
      id: j.id,
      type: j.type,
      title: j.title,
      releaseDate: j.releaseDate,
      priority: j.priority,
      successors: j.successors,
      predecessors: j.predecessors,
      tags: j.tags,
    })),
  };
}

export interface Promoted {
  job: Job;
  by: "agent" | "rule";
  reason: string;
}

/** Promotes one item: the agent's checked pick, else the rule's first. Null when there is nothing to promote. */
export async function promoteOne(env: Env, repo: RepoConfig, ask: AskAgent = realAsk): Promise<Promoted | null> {
  const ordered = ruleOrder(repo, await candidates(env, repo));
  if (!ordered.length) return null;
  const dir = join(env.dirs.state, `promote-${repo.id}`);
  mkdirSync(dir, { recursive: true });
  const f = facts(repo, ordered);
  writeFileSync(join(dir, "facts.json"), JSON.stringify(f, null, 1));
  const ids = new Set(f.candidates.map((c) => c.id));
  const skill = readFileSync(join(env.root, "skills", "agent-dev-promote", "SKILL.md"), "utf8").replace(/^---[\s\S]*?---\s*/, "");
  const prompt = `${skill}\n\nThe facts:\n${JSON.stringify(f, null, 1)}\n`;

  let chosen: Promoted | null = null;
  for (let attempt = 0; attempt < 2 && !chosen; attempt++) {
    try {
      const pick = parsePick(await ask(prompt, repo, env));
      if (pick && ids.has(pick.id)) chosen = { job: ordered.find((j) => j.id === pick.id)!, by: "agent", reason: pick.reason || "chosen by the agent" };
      else env.log(`promote: the agent's pick ${pick ? `'${pick.id}' is not a candidate` : "could not be read"}${attempt ? "; using the order" : "; asking again"}`);
    } catch (err) {
      env.log(`promote: the agent failed (${(err as Error).message}); using the order`);
      break;
    }
  }
  const src = (j: Job) => j.origin as Source;
  const ref = (id: string) => env.boardFor(src(ordered[0]!)).itemRef(id);
  if (!chosen) chosen = { job: ordered[0]!, by: "rule", reason: why(repo, ordered[0]!, ref) };
  writeFileSync(join(dir, "pick.json"), JSON.stringify({ id: chosen.job.id, by: chosen.by, reason: chosen.reason, at: env.now().toISOString() }));

  const board = env.boardFor(src(chosen.job));
  try {
    await board.promote(repo, src(chosen.job), chosen.job.id);
  } catch (err) {
    if (err instanceof ClaimLost) {
      env.log(`promote: ${err.message}; nothing promoted this run`);
      return null;
    }
    throw err;
  }
  await board.comment(src(chosen.job), chosen.job.id, `Promoted by agent-dev${chosen.by === "rule" ? " (by rule)" : ""}: ${chosen.reason}`);
  env.say(`${repo.id}: promoted ${ref(chosen.job.id)} ${chosen.by === "rule" ? "by rule" : "by the agent"}: ${chosen.reason}`);
  return chosen;
}

/** A free work seat in the repo, counting every phase against the ceiling as dispatch does. */
async function seatFree(env: Env, repo: RepoConfig): Promise<boolean> {
  const mine = (await env.state.table().load()).filter((s) => s.repo === repo.id);
  const active = mine.filter((s) => s.kind === ISSUE && s.phase === ACTIVE).length;
  return active < repo.cap && mine.length < repo.ceiling;
}

/** The step a work run adds when the person turned the agent on. */
export function promoteHooks(env: Env, repo: RepoConfig, ask: AskAgent = realAsk): WorkHooks {
  if (!repo.pick.agent) return {};
  return {
    afterDispatch: async (c: Counts, q: Queue) => {
      // Only when nothing ready was waiting at the start of the run, and a seat is still free.
      if (q.eligible.some((j) => j.repo === repo.id) || !(await seatFree(env, repo))) return;
      let p: Promoted | null;
      try {
        p = await promoteOne(env, repo, ask);
      } catch (err) {
        env.log(`promote: ${(err as Error).message}`);
        c.failed++;
        return;
      }
      if (!p) return;
      c.promoted++;
      const t = typeOf(repo, p.job.type)!;
      const where = await home(env, repo);
      // Claim and start the worker now: no waiting a tick for the next run.
      try {
        if (await dispatchOne(env, repo, { ...p.job, state: t.ready.state }, ISSUE, where)) c.dispatched++;
      } catch (err) {
        env.log(`promote: ${p.job.id} is ready, but its worker did not start: ${(err as Error).message}`);
        c.failed++;
      }
    },
  };
}
