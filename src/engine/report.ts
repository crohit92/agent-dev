// What is in flight, and what waits on a person. Empty sections still print:
// "nothing to report" and "silence" must never look the same.

import type { Job } from "../boards/types.ts";
import type { RepoConfig } from "../config/schema.ts";
import { ACTIVE, ISSUE, PASSIVE, REVIEW, type Slot } from "../state/slots.ts";
import type { Decision } from "./decisions.ts";
import { readOutcome, type Outcome } from "./outcome.ts";
import type { Queue } from "./queue.ts";

const DAY = 86_400_000;

function stalled(s: Slot, o: Outcome | null): boolean {
  return !!s.nudgedAt && s.phase === PASSIVE && String(o?.status ?? "working") === "working";
}

/** Why a slot waits on a person at its pane: lost, stalled, blocked, or "". */
function stuck(s: Slot, o: Outcome | null): string {
  if (s.state === "lost") return "lost";
  if (stalled(s, o)) return "stalled";
  if (s.agentStatus === "blocked" || String(o?.status ?? "").toLowerCase() === "blocked") return "blocked";
  return "";
}

const note = (o: Outcome | null) => String(o?.question ?? o?.detail ?? "");

function since(at: string): string {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function repoLine(repo: RepoConfig, mine: Slot[]): string {
  const active = mine.filter((s) => s.kind === ISSUE && s.phase === ACTIVE).length;
  const reviews = mine.filter((s) => s.kind === REVIEW && s.phase === ACTIVE).length;
  return `${repo.id}: active ${active}/${repo.cap}  total ${mine.length}/${repo.ceiling}  reviews ${reviews}/${repo.review_cap}`;
}

/** The dashboard's view of the table: each repo's header, then its slots. */
export function boardRows(rows: Slot[], repos: RepoConfig[]) {
  const ids = new Set(repos.map((r) => r.id));
  const slots = [...rows]
    .sort((a, b) => a.index - b.index)
    .filter((s) => ids.has(s.repo))
    .map((s) => {
      const o = readOutcome(s);
      return {
        // The index alone is reused, so a new job could inherit a focused block's key.
        key: `slot:${s.index}:${s.jobId}`,
        index: s.index,
        repo: s.repo,
        kind: s.kind,
        jobId: s.jobId,
        title: s.title,
        agent: s.agent,
        pr: s.pr,
        phase: s.phase,
        worktree: s.worktree,
        agentStatus: s.agentStatus,
        since: since(s.statusAt),
        outcome: String(o?.status ?? ""),
        note: note(o),
        stuck: stuck(s, o),
        gate: s.gateState,
        gateMinutes: s.gateMinutes,
      };
    });
  return { repos: repos.map((r) => ({ id: r.id, line: repoLine(r, rows.filter((s) => s.repo === r.id)) })), slots };
}

export function render(rows: Slot[], q: Queue, repos: RepoConfig[] | null, live: Set<string> | null, decisions: Decision[], paused: Record<string, string> = {}, now = new Date()): string {
  const lines: string[] = [];
  for (const [id, n] of Object.entries(paused)) {
    lines.push(`PAUSED ${id} since ${n}: no new items or reviews are claimed. Resume with \`/agent-dev resume\` in its checkout.`);
  }
  if (repos === null) lines.push(`Slots: ${rows.length} (config unavailable)`);
  else for (const r of repos) lines.push(repoLine(r, rows.filter((s) => s.repo === r.id)));
  for (const s of [...rows].sort((a, b) => a.index - b.index)) {
    const o = readOutcome(s);
    let flag = s.state === "lost" ? "  <-- LOST WORK" : "";
    if (stalled(s, o)) flag += `  <-- STALLED (idle since ${s.statusAt || "?"})`;
    if (live !== null && !live.has(s.paneId)) flag += s.paneId ? "  pane gone" : "  no pane yet";
    const pr = s.pr ? `  #${s.pr}` : "";
    const g = s.gateState ? `  gate=${s.gateState}${s.gateState === "waiting-copilot" ? ` ${s.gateMinutes}m` : ""}` : "";
    lines.push(`  [${s.index}] ${s.kind} ${s.jobId} ${s.phase}${pr}  ${s.agent}  pane=${s.paneId}  ports=${s.uxPort}/${s.mockPort}${g}${flag}`);
    if (o && o.status !== undefined && o.status !== "working") lines.push(`        outcome: ${String(o.status)}  ${note(o)}`.trimEnd());
    if (s.state === "lost") lines.push(`        uncommitted work may be in ${s.worktree}`);
  }
  const list = (label: string, jobs: Job[], fmt: (j: Job) => string) => {
    lines.push(`${label}: ${jobs.length}`);
    for (const j of jobs.slice(0, 10)) lines.push(`  ${fmt(j)}`);
  };
  list("Queued", q.eligible, (j) => `${j.repo} ${j.id}  ${j.title}`);
  list("To review", q.toReview, (j) => `${j.repo} #${j.id}  ${j.title}  (${j.author})`);
  lines.push(decisions.length ? "Needs your decision:" : "Needs your decision: none");
  const age = (d: Decision) => (d.askedAt ? now.getTime() - Date.parse(d.askedAt) : NaN);
  const pending = [...decisions].sort((a, b) => Number(!(age(a) >= DAY)) - Number(!(age(b) >= DAY)) || (a.askedAt || "~").localeCompare(b.askedAt || "~"));
  for (const d of pending) {
    const old = age(d) >= DAY;
    lines.push(`${old ? "! " : "  "}${d.repo} ${d.id}  ${d.title}${old ? `  (waiting ${Math.floor(age(d) / DAY)}d)` : ""}`);
    if (d.question) lines.push(`        ${d.question}`);
    lines.push(`        ${d.url}`);
  }
  return lines.join("\n");
}

export function badges(rows: Slot[], repo: RepoConfig, decisions = 0): Record<string, string> {
  const mine = rows.filter((s) => s.repo === repo.id);
  const active = mine.filter((s) => s.kind === ISSUE && s.phase === ACTIVE).length;
  const tokens: Record<string, string> = { active: `${active}/${repo.cap}`, total: `${mine.length}/${repo.ceiling}` };
  const lost = mine.filter((s) => s.state === "lost").length;
  if (lost) tokens.lost = String(lost);
  if (decisions) tokens.decisions = String(decisions);
  return tokens;
}
