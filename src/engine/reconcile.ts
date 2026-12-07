// `reconcile [--apply]`: match the slot table against live herdr panes, and
// recover only where nothing can be lost:
//   a review with no pane is dropped (it holds a read-only checkout);
//   an item with no pane and a clean, pushed tree is handed back;
//   an item with no pane and work in its tree is marked LOST, never removed.
// A row with no pane yet, a DONE row, and a settled outcome are left alone.

import type { RepoConfig } from "../config/schema.ts";
import { DONE, PASSIVE, REVIEW, type Slot } from "../state/slots.ts";
import type { Env } from "./env.ts";
import { sweepSlot } from "./lifecycle.ts";
import { hasWork, settled } from "./outcome.ts";

export type FixAction = "mark-lost" | "hand-back" | "drop-review" | "save-first";
export interface Fix {
  slot: Slot;
  action: FixAction;
  why: string;
}

export async function planFixes(env: Env, repos: RepoConfig[], rows: Slot[], live: Set<string>): Promise<Fix[]> {
  const ids = new Set(repos.map((r) => r.id));
  const fixes: Fix[] = [];
  for (const slot of rows) {
    if (!ids.has(slot.repo) || !slot.paneId || slot.phase === DONE || settled(slot) || live.has(slot.paneId)) continue;
    const gone = `pane ${slot.paneId} is gone`;
    if (slot.kind === REVIEW) fixes.push({ slot, action: "drop-review", why: `${gone}; a review holds no work` });
    else if (await hasWork(env, slot.worktree)) {
      fixes.push({
        slot,
        action: slot.state === "lost" ? "save-first" : "mark-lost",
        why: `${gone}; work in ${slot.worktree}: save it, then \`agent-dev sweep --force\``,
      });
    } else fixes.push({ slot, action: "hand-back", why: `${gone}; worktree clean and pushed` });
  }
  return fixes;
}

/** Carries out the safe fixes; returns how many failed. */
export async function applyFixes(env: Env, repos: RepoConfig[], fixes: Fix[]): Promise<number> {
  const byId = new Map(repos.map((r) => [r.id, r]));
  const table = env.state.table();
  let failed = 0;
  for (const f of fixes) {
    if (f.action === "mark-lost") {
      await table.mark(f.slot.index, "lost", f.slot.paneId);
      await table.setPhase(f.slot.index, PASSIVE, f.slot.paneId);
    } else if (f.action === "hand-back" || f.action === "drop-review") {
      if (!(await sweepSlot(env, byId.get(f.slot.repo)!, f.slot, f.action === "hand-back" ? "hand-back" : "none"))) failed++;
    }
  }
  return failed;
}

/** 0 nothing left to fix, 1 something needs fixing (or a person), 2 failed. */
export async function cmdReconcile(env: Env, repos: RepoConfig[], argv: string[]): Promise<number> {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--apply")) {
    env.log("usage: agent-dev reconcile [--apply]");
    return 2;
  }
  const apply = argv[0] === "--apply";
  let live: Set<string>;
  try {
    live = await env.term.paneIds(); // every workspace: earlier workers stay where they opened
  } catch (err) {
    env.log(`reconcile could not run: ${(err as Error).message}`);
    return 2;
  }
  const fixes = await planFixes(env, repos, await env.state.table().load(), live);
  for (const f of fixes) {
    const verb = apply || f.action === "save-first" ? f.action : `would ${f.action}`;
    env.say(`[${f.slot.index}] ${f.slot.repo} ${f.slot.kind} ${f.slot.jobId}: ${verb} -- ${f.why}`);
  }
  if (!fixes.length) {
    env.say("nothing to reconcile");
    return 0;
  }
  if (!apply) return 1;
  if (await applyFixes(env, repos, fixes)) return 2;
  return fixes.some((f) => f.action === "mark-lost" || f.action === "save-first") ? 1 : 0;
}
