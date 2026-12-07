// Reaping on herdr events. Two things carry this module: the event stream is
// machine-wide, so most events are not ours; and a pane that exits with no
// final outcome is lost work, not a finished job.
//
// done and failed hand the row to sweepSlot. `merged` is only the worker's
// claim, so it sweeps only when the gate agrees. pr-opened, blocked and
// needs-decision only free the seat.

import type { RepoConfig } from "../config/schema.ts";
import { mergeCheck, TERMINAL } from "../prs/merge-gate.ts";
import { ACTIVE, DONE, PASSIVE } from "../state/slots.ts";
import type { Env } from "./env.ts";
import { sweepSlot } from "./lifecycle.ts";
import { outcomePr, readOutcome, status } from "./outcome.ts";

const FINAL = new Set(["done", "failed"]);
const PASSIVE_OUTCOMES = new Set(["pr-opened", "blocked", "needs-decision", "merged"]); // merged: unverified

export type ReapResult = "ignored" | "held" | "passive" | "active" | "swept" | "done" | "lost";

type Event = { event?: string; data?: Record<string, unknown> };

export async function reapEvent(env: Env, event: Event, repos: RepoConfig[] | null): Promise<ReapResult> {
  const data = event.data ?? {};
  const pane = String(data.pane_id ?? "");
  const agentStatus = String(data.agent_status ?? "");
  // The data's own type is the schema's discriminator; the envelope's name is the fallback.
  const name = String(data.type ?? event.event ?? "");
  if (!pane) {
    env.log("reap: no pane id in payload"); // loud: a payload change would otherwise ignore everything
    return "ignored";
  }
  const table = env.state.table();
  const slot = await table.findByPane(pane);
  if (!slot) {
    env.log(`reap: pane ${pane} is not ours`);
    return "ignored";
  }
  if (agentStatus) await table.setAgentStatus(slot.index, agentStatus, env.now().toISOString(), slot.paneId);
  const outcome = readOutcome(slot);
  const result = status(outcome);
  const gone = name === "pane_exited" || name === "pane_closed";

  if (gone && slot.phase === DONE) return "done"; // a sweep owns the row; nothing can be lost
  if (gone && !FINAL.has(result)) {
    // Gone with nothing final written: uncommitted work may be in the tree. LOST keeps `work` from prompting a dead agent.
    const pr = outcomePr(env, slot, outcome);
    if (pr && !slot.pr) await table.setPr(slot.index, pr);
    await table.mark(slot.index, "lost", slot.paneId);
    await table.setPhase(slot.index, PASSIVE, slot.paneId);
    env.log(`LOST WORK: slot ${slot.index} (${slot.repo} ${slot.jobId}) exited with outcome '${result || "none"}'. Check ${slot.worktree} for uncommitted changes.`);
    return "lost";
  }

  const repo = repos?.find((r) => r.id === slot.repo) ?? null;
  if (result === "merged" && repo) {
    const pr = outcomePr(env, slot, outcome);
    if (pr) {
      try {
        if (TERMINAL.has((await mergeCheck(repo, pr, env.prs, env.now().getTime())).state)) {
          return (await sweepSlot(env, repo, slot, "close")) ? "swept" : "done";
        }
      } catch (err) {
        env.log(`reap: merge check for PR ${pr} failed: ${(err as Error).message}`);
      }
    }
  }
  if (FINAL.has(result)) {
    if (!repo) {
      await table.setPhase(slot.index, DONE, slot.paneId);
      env.log(`reap: slot ${slot.index} is done; sweep deferred (no config)`);
      return "done";
    }
    return (await sweepSlot(env, repo, slot, result === "failed" ? "failed" : "close")) ? "swept" : "done";
  }
  if (PASSIVE_OUTCOMES.has(result)) {
    const pr = outcome?.pr;
    if (result === "pr-opened" && typeof pr === "number") await table.setPr(slot.index, pr);
    await table.setPhase(slot.index, PASSIVE, slot.paneId);
    return "passive";
  }
  // No outcome yet, or working: herdr's own agent status decides the seat.
  if (agentStatus === "blocked") {
    await table.setPhase(slot.index, PASSIVE, slot.paneId);
    return "passive";
  }
  if (agentStatus === "working" && (result === "" || result === "working")) {
    await table.setPhase(slot.index, ACTIVE, slot.paneId);
    return "active";
  }
  return "held";
}

/**
 * `reap`: a herdr event fired (HERDR_PLUGIN_EVENT_JSON). A freed seat is
 * filled at once by a detached work run rather than at the next timer tick.
 */
export async function cmdReap(env: Env, repos: RepoConfig[] | null, eventJson: string): Promise<number> {
  let event: Event = {};
  try {
    const doc = JSON.parse(eventJson || "{}");
    if (doc && typeof doc === "object") event = doc;
  } catch {
    event = {};
  }
  const pane = String(event.data?.pane_id ?? "");
  const before = pane ? await env.state.table().findByPane(pane) : null;
  const result = await reapEvent(env, event, repos);
  env.say(result);
  // herdr reports status changes constantly; only the change that frees a seat counts.
  const freed = result === "swept" || (before !== null && before.phase === ACTIVE && ["passive", "done", "lost"].includes(result));
  if (freed && before && repos?.some((r) => r.id === before.repo) && env.state.paused(before.repo) === null) {
    env.spawn(["work", "--repo", before.repo], "work.log");
  }
  return 0;
}

/** `release <index>`: drop a slot row by hand. */
export async function cmdRelease(env: Env, argv: string[]): Promise<number> {
  if (argv.length !== 1 || !/^\d+$/.test(argv[0]!)) {
    env.log("usage: agent-dev release <index>");
    return 2;
  }
  const slot = await env.state.table().release(Number(argv[0]));
  if (!slot) {
    env.say(`no slot ${argv[0]}`);
    return 1;
  }
  env.say(`released slot ${slot.index}: ${slot.repo} ${slot.jobId} (pane ${slot.paneId || "none"}, worktree ${slot.worktree || "none"})`);
  return 0;
}
