// What a worker said it did (its outcome file), and what its worktree holds.

import { existsSync, readFileSync, statSync } from "node:fs";
import { outcomePath, type Slot } from "../state/slots.ts";
import type { Env } from "./env.ts";

export type Outcome = Record<string, unknown>;

export const FINAL = new Set(["done", "failed"]); // a sweep closes or hands back the item
export const HUMAN_FIRST = new Set(["blocked", "needs-decision"]); // a person clears these; never prompt over them
// The worker said it pushed and stopped, or claims a merge that has not landed.
// `working` waits: a merge would close the pane under a live turn.
export const READY_TO_MERGE = new Set(["pr-opened", "merged"]);

export function readOutcome(slot: Pick<Slot, "worktree">): Outcome | null {
  if (!slot.worktree) return null;
  const path = outcomePath(slot);
  if (!existsSync(path)) return null;
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? doc : null; // a bare list or string says nothing
  } catch {
    return null;
  }
}

export function status(o: Outcome | null): string {
  return String(o?.status ?? "").toLowerCase();
}

/** When the outcome file last changed, as local ISO time; "" when unknown. */
export function outcomeTime(slot: Pick<Slot, "worktree">): string {
  try {
    return new Date(statSync(outcomePath(slot)).mtimeMs).toISOString();
  } catch {
    return "";
  }
}

/** The slot's PR, else the outcome's. A value that is not a number is no PR, and says so. */
export function outcomePr(env: Pick<Env, "log">, slot: Slot, o: Outcome | null): number | null {
  if (slot.pr) return slot.pr;
  const pr = o?.pr;
  if (pr === undefined || pr === null) return null;
  if (typeof pr === "number" && Number.isInteger(pr)) return pr;
  if (typeof pr === "string" && /^\s*\d+\s*$/.test(pr)) return Number(pr);
  env.log(`slot ${slot.index} (${slot.repo} ${slot.jobId}): outcome pr ${JSON.stringify(pr)} is not a PR number; ignored`);
  return null;
}

/**
 * True when the tree holds anything a hand-back would destroy: uncommitted
 * changes, or a HEAD no remote branch contains. A git failure counts as work.
 */
export async function hasWork(env: Env, worktree: string): Promise<boolean> {
  if (!worktree || !existsSync(worktree)) return false;
  const st = await env.git(worktree, ["status", "--porcelain"]);
  const remotes = await env.git(worktree, ["branch", "-r", "--contains", "HEAD"]);
  if (!st.ok || !remotes.ok) return true;
  return st.out.trim() !== "" || remotes.out.trim() === "";
}

/** A final outcome (a sweep closes the item) or one a person clears first: handing either back would undo it. */
export function settled(slot: Slot): boolean {
  const s = status(readOutcome(slot));
  return FINAL.has(s) || HUMAN_FIRST.has(s);
}

/** A lost slot whose item can go back to ready with nothing lost. */
export async function canHandBack(env: Env, slot: Slot): Promise<boolean> {
  return !settled(slot) && !(await hasWork(env, slot.worktree));
}
