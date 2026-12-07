// The work queue, worked out in one place so nothing else re-derives it.
//
// Exit codes are three-way on purpose:
//   0  something can be started; the lists are on stdout
//   1  the check ran and nothing can be started
//   2  the check could not run
// An unattended loop that cannot tell "empty" from "broken" reports a clean
// board every time it fails. This module writes nothing.

import { boardFor as realBoardFor } from "../boards/registry.ts";
import { hasTag, type BoardSource, type Job } from "../boards/types.ts";
import { ConfigError, load } from "../config/load.ts";
import type { RepoConfig, Source } from "../config/schema.ts";
import { selectRepos } from "../config/select.ts";
import { userConfigPath } from "../dirs.ts";
import { GitHubPrs } from "../prs/github.ts";
import { RunError } from "../util/run.ts";

export interface Queue {
  eligible: Job[];
  decisions: Job[];
  toReview: Job[];
}

export interface QueueDeps {
  boardFor: (src: Source) => BoardSource;
  /** PRs that want a review, per repo. Absent: none. */
  reviews?: (repo: RepoConfig) => Promise<Job[]>;
}

/** Sort key: listed values in list order, else lower number first; anything else last. */
export function rank(repo: RepoConfig, job: Job): [number, number] {
  const order = repo.pick.priority_order;
  if (order.length) {
    const at = order.indexOf(job.priority);
    return at < 0 ? [1, 0] : [0, at];
  }
  const n = job.priority.trim() === "" ? Number.NaN : Number(job.priority);
  return Number.isFinite(n) ? [0, n] : [1, 0];
}

function byRank(repo: RepoConfig) {
  return (a: Job, b: Job) => {
    const [x, y] = [rank(repo, a), rank(repo, b)];
    return x[0] - y[0] || x[1] - y[1];
  };
}

/** Where a ready job goes: started, asked about, or left alone. */
export function sortOut(repo: RepoConfig, job: Job): "eligible" | "decision" | "held" {
  const decision = repo.decision_tag;
  const holds = repo.pick.hold_tags.filter((t) => !decision || t.toLowerCase() !== decision.toLowerCase());
  if (holds.some((t) => hasTag(job.tags, t))) return "held"; // a person holds it
  if (decision && hasTag(job.tags, decision)) return "decision"; // a question, not work
  return "eligible";
}

export async function buildQueue(repos: RepoConfig[], deps: QueueDeps): Promise<Queue> {
  const q: Queue = { eligible: [], decisions: [], toReview: [] };
  for (const repo of repos) {
    const eligible: Job[] = [];
    for (const src of repo.source) {
      for (const job of await deps.boardFor(src).fetchReady(repo, src)) {
        const where = sortOut(repo, job);
        if (where === "eligible") eligible.push(job);
        else if (where === "decision") q.decisions.push(job);
      }
    }
    // One stable sort per repo, across its sources. Repos never mix: each ranks by its own field.
    if (repo.pick.priority_field) eligible.sort(byRank(repo));
    q.eligible.push(...eligible);
    if (deps.reviews) q.toReview.push(...(await deps.reviews(repo)));
  }
  return q;
}

function asRow(j: Job) {
  return {
    id: j.id,
    repo: j.repo,
    title: j.title,
    kind: j.kind,
    type: j.type,
    url: j.url,
    state: j.state,
    tags: j.tags,
    priority: j.priority,
    author: j.author,
    branch: j.branch,
  };
}

export interface CmdQueueDeps extends QueueDeps {
  loadRepos: () => RepoConfig[];
  print: (s: string) => void;
  warn: (s: string) => void;
}

/** `queue [--repo ID | --path DIR]`: print the lists. Exit 0 / 1 / 2 as above. */
export async function cmdQueue(argv: string[], deps: CmdQueueDeps): Promise<number> {
  let q: Queue;
  try {
    const { repos } = selectRepos(deps.loadRepos(), argv);
    q = await buildQueue(repos, deps);
  } catch (err) {
    if (!(err instanceof RunError || err instanceof ConfigError)) throw err;
    deps.warn(`queue check failed: ${err.message}`);
    return 2;
  }
  deps.print(JSON.stringify({ eligible: q.eligible.map(asRow), decisions: q.decisions.map(asRow), toReview: q.toReview.map(asRow) }, null, 1));
  // Decisions alone are not 0: nothing the loop can do moves them.
  return q.eligible.length ? 0 : 1;
}

export async function realQueueDeps(): Promise<CmdQueueDeps> {
  const path = await userConfigPath();
  const prs = new GitHubPrs();
  return {
    loadRepos: () => load(path),
    boardFor: realBoardFor,
    reviews: async (repo) => (repo.review ? prs.reviewQueue(repo.review, repo.id) : []),
    print: console.log,
    warn: console.error,
  };
}
