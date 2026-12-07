// What waits on a person, and how their answer gets back. agent-dev lists;
// it never asks. The dashboard asks, one question at a time.
//
// Three sources: items tagged for a decision on the board, workers that
// wrote needs-decision, and PRs that have waited on Copilot past the
// project's copilot_wait_minutes. Answering the last asks Copilot again.

import { ConfigError, repoById } from "../config/load.ts";
import type { RepoConfig, Source } from "../config/schema.ts";
import { ACTIVE, ISSUE, outcomePath } from "../state/slots.ts";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Env } from "./env.ts";
import { outcomeTime, readOutcome, status } from "./outcome.ts";
import type { Queue } from "./queue.ts";

export interface Decision {
  repo: string;
  id: string;
  title: string;
  url: string;
  question: string;
  agent: string;
  paneId: string;
  askedAt: string;
  source: "board" | "outcome" | "both" | "copilot";
  pr?: number;
}

export async function collectDecisions(env: Env, repos: RepoConfig[], q: Queue): Promise<Decision[]> {
  const byId = new Map(repos.map((r) => [r.id, r]));
  const entries = new Map<string, Decision>();
  const key = (repo: string, id: string) => `${repo}\u0000${id}`;
  for (const j of q.decisions) {
    entries.set(key(j.repo, j.id), { repo: j.repo, id: j.id, title: j.title, url: j.url, question: "", agent: "", paneId: "", askedAt: "", source: "board" });
  }
  for (const s of await env.state.table().load()) {
    const repo = byId.get(s.repo);
    if (s.kind !== ISSUE || !repo) continue;
    const k = key(s.repo, s.jobId);
    const o = readOutcome(s) ?? {};
    if (status(o) === "needs-decision") {
      const e = entries.get(k) ?? { repo: s.repo, id: s.jobId, title: s.title, url: s.url, question: "", agent: "", paneId: "", askedAt: "", source: "outcome" as const };
      if (entries.has(k)) e.source = "both";
      Object.assign(e, { question: String(o.question ?? o.detail ?? ""), agent: s.agent, paneId: s.paneId, askedAt: outcomeTime(s) });
      entries.set(k, e);
    } else if (entries.has(k)) Object.assign(entries.get(k)!, { agent: s.agent, paneId: s.paneId });
    else if (s.pr && s.gateState === "waiting-copilot" && s.gateMinutes >= repo.copilot_wait_minutes) {
      entries.set(k, {
        repo: s.repo,
        id: s.jobId,
        title: s.title,
        url: s.url,
        question: `Copilot has not reviewed PR #${s.pr}'s latest commit after ${s.gateMinutes} minutes, so agent-dev will not merge it. Answer to ask Copilot to review it again.`,
        agent: s.agent,
        paneId: s.paneId,
        askedAt: new Date(env.now().getTime() - s.gateMinutes * 60_000).toISOString(),
        source: "copilot",
        pr: s.pr,
      });
    }
  }
  return [...entries.values()].sort((a, b) => Number(a.askedAt === "") - Number(b.askedAt === "") || a.askedAt.localeCompare(b.askedAt) || a.id.localeCompare(b.id));
}

/**
 * Posts the answer, clears the decision tag, and hands the item back to
 * whoever waits: a worker is woken; an item with no slot goes back to ready.
 * A Copilot wait is answered by asking Copilot to review again.
 */
export async function answer(env: Env, repos: RepoConfig[], repoId: string, jobId: string, text: string): Promise<"prompted" | "restored" | "copilot-requested"> {
  const repo = repoById(repos, repoId);
  const table = env.state.table();
  const slot = await table.findByJob(repoId, jobId);
  if (slot && slot.pr && slot.gateState === "waiting-copilot" && status(readOutcome(slot)) !== "needs-decision") {
    if (!repo.review) throw new ConfigError(`repo '${repo.id}' has no [repo.review]; cannot ask Copilot`);
    await env.prs.requestCopilot(repo.review.repo, slot.pr);
    return "copilot-requested";
  }
  const origin = (slot?.origin && Object.keys(slot.origin).length ? slot.origin : repo.source[0]) as Source | undefined;
  if (!origin) throw new ConfigError(`repo '${repo.id}' has no [[repo.source]]`);
  const board = env.boardFor(origin);
  await board.comment(origin, jobId, `Decision: ${text}`);
  if (repo.decision_tag) await board.untag(origin, jobId, repo.decision_tag);
  if (slot) {
    await table.setPhase(slot.index, ACTIVE, slot.paneId);
    const path = outcomePath(slot);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ status: "working" })); // a racing reap must not read the old needs-decision
    await env.term.promptAgent(slot.agent, `Decision: ${text}\nContinue from where you stopped${repo.decision_tag ? "; the tag is cleared" : ""}.`);
    return "prompted";
  }
  await board.restoreReady(repo, origin, jobId);
  return "restored";
}
