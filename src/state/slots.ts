// The slot table: what is in flight, where, and on which ports. Plus the
// small per-repo files in the state folder: pause, seats, workspace, and the
// one-work-run-per-repo lock.
//
// The table is a file because a slot outlives the process that claimed it:
// a herdr event is a different process from the run that started the worker.
// Every change is a locked read-modify-write, because those processes can run
// at the same moment and a lost update would start workers past the limit.
//
// This file is the only place a slot's number is chosen. Running across
// several machines later would change it here and nowhere else.

import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ConfigError } from "../config/load.ts";
import type { RepoConfig } from "../config/schema.ts";
import { LockBusy, WorkBusy, withLock } from "./lock.ts";

export const HELD = "held";
export const LOST = "lost";
export const ISSUE = "issue";
export const REVIEW = "review";
// `state` says whether the pane is alive; `phase` says whether it takes a seat.
export const ACTIVE = "active"; // working: takes a seat
export const PASSIVE = "passive"; // waiting on a person: keeps its slot, frees its seat
export const DONE = "done";

// A work run that starts several workers can take minutes.
export const WORK_LOCK_WAIT_MS = 300_000;

export const Slot = z.object({
  index: z.number().int().min(0),
  repo: z.string(),
  jobId: z.string(),
  uxPort: z.number().int(),
  mockPort: z.number().int(),
  paneId: z.string().default(""),
  agent: z.string().default(""),
  branch: z.string().default(""),
  worktree: z.string().default(""),
  state: z.enum([HELD, LOST]).default(HELD),
  kind: z.enum([ISSUE, REVIEW]).default(ISSUE),
  phase: z.enum([ACTIVE, PASSIVE, DONE]).default(ACTIVE),
  pr: z.number().int().nullable().default(null),
  title: z.string().default(""),
  url: z.string().default(""),
  origin: z.record(z.string(), z.unknown()).default({}), // the board or review table the job came from
  prompted: z.string().default(""), // the last prompt key sent; the same key is never sent twice
  agentStatus: z.string().default(""), // herdr's last agent status for the pane
  statusAt: z.string().default(""),
  nudgedAt: z.string().default(""), // when an idle worker with no outcome was nudged
  notesSeen: z.string().default(""), // newest PR comment already passed to the worker
  gateState: z.string().default(""), // the merge gate's last word on the PR
  gateMinutes: z.number().int().default(0), // minutes the PR has waited on Copilot, while it does
});
export type Slot = z.infer<typeof Slot>;
export type Ports = RepoConfig["ports"];

/** A slot's ports are worked out from its number, never looked up, so no two slots share one. */
export function portPair(ports: Ports, index: number): [number, number] {
  return [ports.ux_base + index * ports.stride, ports.mock_base + index * ports.stride];
}

export interface ClaimRequest {
  repo: string;
  jobId: string;
  cap: number;
  ceiling: number;
  ports: Ports;
  kind?: Slot["kind"];
  reviewCap?: number;
  title?: string;
  url?: string;
  origin?: Record<string, unknown>;
}

// Per-job files live in the worktree, so the worker and its hooks can always write them.
export const JOB_DIR = ".agent-dev";

export function jobDir(worktree: string): string {
  if (!worktree) throw new Error("slot has no worktree yet");
  return join(worktree, JOB_DIR);
}
export const slotFile = (worktree: string) => join(jobDir(worktree), "slot.json");
export const briefFile = (worktree: string) => join(jobDir(worktree), "brief.md");
export const outcomePath = (slot: Pick<Slot, "worktree">) => join(jobDir(slot.worktree), "outcome.json");

/** Writes the whole file or nothing: a temp file per process, then a rename over the old one. */
export function writeWhole(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function lowestFree(taken: Set<number>): number {
  let n = 0;
  while (taken.has(n)) n++;
  return n;
}

export class Table {
  readonly lockPath: string;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.lockPath = path.replace(/\.json$/, "") + ".lock";
  }

  /** Runs a read-modify-write under the lock. `fn` may change `rows`; return true to save them. */
  private async change<T>(fn: (rows: Slot[]) => { save: boolean; value: T }): Promise<T> {
    return withLock(this.lockPath, async () => {
      const rows = this.read();
      const { save, value } = fn(rows);
      if (save) writeWhole(this.path, JSON.stringify(rows, null, 1));
      return value;
    });
  }

  private read(): Slot[] {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8").trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    if (!raw) return [];
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      throw new Error(`${this.path} is not JSON: ${(err as Error).message}`);
    }
    // A key an older version wrote is dropped, never fatal; a new key gets its default.
    const parsed = z.array(Slot).safeParse(doc);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new Error(`${this.path}: '${issue.path.join(".")}' ${issue.message}`);
    }
    return parsed.data;
  }

  /** A locked read of every row. */
  load(): Promise<Slot[]> {
    return this.change(() => ({ save: false, value: structuredClone(this.read()) }));
  }

  /**
   * Claims a slot, or null when the repo has no seat for it. Per repo: `cap`
   * bounds active work slots, `reviewCap` active review slots, and `ceiling`
   * every slot in every phase. A passive slot keeps its number, ports,
   * worktree and pane but frees its seat, so waiting work never blocks new work.
   */
  claim(req: ClaimRequest): Promise<Slot | null> {
    const kind = req.kind ?? ISSUE;
    return this.change((rows) => {
      if (rows.some((s) => s.repo === req.repo && s.jobId === req.jobId && s.kind === kind)) return { save: false, value: null };
      const mine = rows.filter((s) => s.repo === req.repo);
      if (mine.length >= req.ceiling) return { save: false, value: null };
      const active = mine.filter((s) => s.kind === kind && s.phase === ACTIVE).length;
      if (active >= (kind === REVIEW ? (req.reviewCap ?? 1) : req.cap)) return { save: false, value: null };
      const index = lowestFree(new Set(rows.map((s) => s.index)));
      const [uxPort, mockPort] = portPair(req.ports, index);
      const slot = Slot.parse({
        index,
        repo: req.repo,
        jobId: req.jobId,
        uxPort,
        mockPort,
        kind,
        title: req.title ?? "",
        url: req.url ?? "",
        origin: { ...req.origin },
      });
      rows.push(slot);
      return { save: true, value: structuredClone(slot) };
    });
  }

  // `paneId` guards against a stale caller: it read the slot, then a release
  // and a new claim reused the number before it wrote. With a pane id, only
  // the row that still holds that pane is touched.
  private update(index: number, paneId: string | undefined, fn: (s: Slot) => void): Promise<void> {
    return this.change((rows) => {
      let hit = false;
      for (const s of rows) {
        if (s.index === index && (paneId === undefined || s.paneId === paneId)) {
          fn(s);
          hit = true;
        }
      }
      return { save: hit, value: undefined };
    });
  }

  setPhase(index: number, phase: Slot["phase"], paneId?: string): Promise<void> {
    return this.update(index, paneId, (s) => {
      if (phase === ACTIVE && s.phase !== ACTIVE) s.nudgedAt = ""; // new work: a stall check starts over
      s.phase = phase;
    });
  }

  setAgentStatus(index: number, status: string, at: string, paneId?: string): Promise<void> {
    return this.update(index, paneId, (s) => {
      s.agentStatus = status;
      s.statusAt = at;
      if (status === "working") s.nudgedAt = ""; // it woke: a later idle spell is a new stall
    });
  }

  setNudged(index: number, at: string, paneId?: string): Promise<void> {
    return this.update(index, paneId, (s) => void (s.nudgedAt = at));
  }

  setPr(index: number, pr: number): Promise<void> {
    return this.update(index, undefined, (s) => void (s.pr = pr));
  }

  setNotesSeen(index: number, at: string, paneId?: string): Promise<void> {
    return this.update(index, paneId, (s) => void (s.notesSeen = at));
  }

  setGate(index: number, state: string, minutes: number, paneId?: string): Promise<void> {
    return this.update(index, paneId, (s) => {
      s.gateState = state;
      s.gateMinutes = minutes;
    });
  }

  setPrompted(index: number, key: string, paneId?: string): Promise<void> {
    return this.update(index, paneId, (s) => void (s.prompted = key));
  }

  mark(index: number, state: Slot["state"], paneId?: string): Promise<void> {
    return this.update(index, paneId, (s) => void (s.state = state));
  }

  attachPane(index: number, p: { paneId: string; agent: string; branch?: string; worktree?: string }): Promise<void> {
    return this.update(index, undefined, (s) => {
      s.paneId = p.paneId;
      s.agent = p.agent;
      s.branch = p.branch || s.branch;
      s.worktree = p.worktree || s.worktree;
    });
  }

  /** Removes the row and returns it, or null when nothing matched. */
  release(index: number, paneId?: string): Promise<Slot | null> {
    return this.change((rows) => {
      const at = rows.findIndex((s) => s.index === index && (paneId === undefined || s.paneId === paneId));
      if (at < 0) return { save: false, value: null };
      const [gone] = rows.splice(at, 1);
      return { save: true, value: gone! };
    });
  }

  async findByJob(repo: string, jobId: string, kind: Slot["kind"] = ISSUE): Promise<Slot | null> {
    return (await this.load()).find((s) => s.repo === repo && s.jobId === jobId && s.kind === kind) ?? null;
  }

  async findByPane(paneId: string): Promise<Slot | null> {
    return (await this.load()).find((s) => s.paneId !== "" && s.paneId === paneId) ?? null;
  }
}

export type Seats = Partial<Record<"cap" | "review_cap", number>>;

/** The per-repo files in the state folder. */
export class State {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  table(): Table {
    return new Table(join(this.dir, "slots.json"));
  }

  private file(prefix: string, repoId: string, ext = ""): string {
    return join(this.dir, `${prefix}-${repoId.replace(/[^A-Za-z0-9_-]+/g, "-")}${ext}`);
  }

  // ---- pause: no new claims or reviews; work in flight still finishes

  pausePath(repoId: string): string {
    return this.file("PAUSE", repoId);
  }

  /** The pause note ("<when> <reason>") while the repo is paused, else null. */
  paused(repoId: string): string | null {
    try {
      return readFileSync(this.pausePath(repoId), "utf8").trim();
    } catch {
      return null;
    }
  }

  pause(repoId: string, note: string): void {
    writeWhole(this.pausePath(repoId), `${note}\n`);
  }

  resume(repoId: string): void {
    rmSync(this.pausePath(repoId), { force: true });
  }

  // ---- seats: overrides the repo's cap and review_cap until a reset

  seatsPath(repoId: string): string {
    return this.file("SEATS", repoId, ".json");
  }

  seats(repoId: string): Seats {
    const path = this.seatsPath(repoId);
    const fix = `; fix it, or run \`agent-dev seats --repo ${repoId} reset\``;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return {};
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      throw new ConfigError(`${path}: not JSON (${(err as Error).message})${fix}`);
    }
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new ConfigError(`${path}: not a JSON object${fix}`);
    for (const [key, value] of Object.entries(doc)) {
      if ((key !== "cap" && key !== "review_cap") || typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new ConfigError(`${path}: ${key} = ${JSON.stringify(value)}: only cap and review_cap, each an integer of 0 or more${fix}`);
      }
    }
    return doc as Seats;
  }

  setSeats(repoId: string, seats: Seats): void {
    writeWhole(this.seatsPath(repoId), `${JSON.stringify(seats)}\n`);
  }

  resetSeats(repoId: string): void {
    rmSync(this.seatsPath(repoId), { force: true });
  }

  /** The repos with each one's seat override applied. */
  withSeats(repos: RepoConfig[]): RepoConfig[] {
    return repos.map((r) => ({ ...r, ...this.seats(r.id) }));
  }

  // ---- workspace: the herdr workspace the repo's new workers open in, and the
  // loop's own pane in it, whose tab they open in. One line each; a file from
  // before the pane was recorded has only the first.

  workspacePath(repoId: string): string {
    return this.file("WORKSPACE", repoId);
  }

  private workspaceLines(repoId: string): string[] {
    try {
      return readFileSync(this.workspacePath(repoId), "utf8").split(/\r?\n/).map((l) => l.trim());
    } catch {
      return [];
    }
  }

  workspace(repoId: string): string | null {
    return this.workspaceLines(repoId)[0] || null;
  }

  /** The pane `start` ran in: new workers open in its tab. null when none was recorded. */
  anchorPane(repoId: string): string | null {
    return this.workspace(repoId) === null ? null : this.workspaceLines(repoId)[1] || null;
  }

  /** Records the workspace id whole, with the loop's pane when known, or removes the record when `ident` is null. */
  setWorkspace(repoId: string, ident: string | null, pane: string | null = null): void {
    const path = this.workspacePath(repoId);
    if (ident === null) {
      try {
        unlinkSync(path);
      } catch {
        // none recorded
      }
      return;
    }
    writeWhole(path, `${ident}\n${pane ? `${pane}\n` : ""}`);
  }

  // ---- one work run per repo: a refill an event started and the timer's run never claim at once

  async workLock<T>(repoId: string, fn: () => Promise<T>, waitMs = WORK_LOCK_WAIT_MS): Promise<T> {
    let started = false;
    try {
      return await withLock(this.file("work", repoId, ".lock"), () => ((started = true), fn()), { waitMs });
    } catch (err) {
      // Only a wait for this lock; a busy lock inside `fn` is its own error.
      if (err instanceof LockBusy && !started) throw new WorkBusy(`another work run on ${repoId} still runs after ${waitMs / 1000}s`);
      throw err;
    }
  }
}
