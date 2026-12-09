// What a pull request needs before it can land, as one word. The merge step
// in `work` and the hook that guards a worker's `gh pr merge` both ask here,
// so no part of agent-dev can merge early.
//
// A PR is never mergeable until
// Copilot has reviewed its head commit AND a person has approved it. The
// person is never a bot, never the PR's author, and never a review posted by
// agent-dev (those carry REVIEW_MARKER).
//
// The first matching row wins:
//   merged, closed, conflict, checks-failed, changes-requested (or draft),
//   threads-open, waiting-copilot, waiting-human, mergeable, waiting-checks,
//   rule-blocked

import { ConfigError, load, repoById } from "../config/load.ts";
import type { RepoConfig } from "../config/schema.ts";
import { userConfigPath } from "../dirs.ts";
import { RunError } from "../util/run.ts";
import { oneLine } from "../util/scrub.ts";
import { GitHubPrs } from "./github.ts";
import { REVIEW_MARKER, type PrHost, type PrReview, type ReviewThread } from "./types.ts";

export const COPILOT = "copilot-pull-request-reviewer";

export const STATES = [
  "merged",
  "closed",
  "conflict",
  "checks-failed",
  "changes-requested",
  "threads-open",
  "waiting-copilot",
  "waiting-human",
  "mergeable",
  "waiting-checks",
  "rule-blocked",
] as const;
export type GateState = (typeof STATES)[number];
/** States the worker can act on. */
export const DRIVE = new Set<GateState>(["changes-requested", "threads-open", "conflict", "checks-failed"]);
export const TERMINAL = new Set<GateState>(["merged", "closed"]);
export const TRIM = 300; // characters of review text in a detail or a prompt

export interface Note {
  id: string;
  author: string;
  at: string;
  body: string;
}

export interface MergeCheck {
  state: GateState;
  detail: string;
  approved: boolean; // a person approved, by the gate's rule
  copilot: boolean; // Copilot reviewed the head commit
  checks: "success" | "failure" | "pending" | "none";
  conflict: boolean;
  url: string;
  title: string;
  head: string;
  /** Minutes since the head commit, while waiting on Copilot; else 0. */
  waitingMinutes: number;
  threads: ReviewThread[];
  notes: Note[];
  /** The change-request reviews that stand, oldest first: a new one is a new round, even with the same body. */
  requests: string[];
}

export interface PrDoc {
  [k: string]: unknown;
  state?: string;
  mergedAt?: string | null;
  isDraft?: boolean;
  author?: { login?: string };
  headRefOid?: string;
  mergeStateStatus?: string;
  mergeable?: string;
  reviewDecision?: string;
  statusCheckRollup?: Array<Record<string, unknown>>;
  reviews?: PrReview[];
  latestReviews?: PrReview[];
  comments?: Array<{ id?: string; author?: { login?: string }; createdAt?: string; body?: string }>;
  commits?: Array<{ oid?: string; committedDate?: string }>;
  url?: string;
  title?: string;
}

export interface GateOptions {
  requireCopilot?: boolean;
  now?: number;
}

const FAILED = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const VERDICTS = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const login = (r: { author?: { login?: string } }) => (r.author?.login ?? "").toLowerCase();

export function trim(text: string): string {
  const t = oneLine(text ?? "");
  return t.length <= TRIM ? t : `${t.slice(0, TRIM - 4).replace(/\s+\S*$/, "")} ...`;
}

function isBot(name: string): boolean {
  return name.endsWith("[bot]") || name === COPILOT || name.startsWith(`${COPILOT}`);
}

/** Copilot has a review on the PR's current head commit. A review of an older commit does not count. */
export function copilotReviewedHead(doc: PrDoc): boolean {
  const head = doc.headRefOid;
  return !!head && (doc.reviews ?? []).some((r) => login(r).startsWith(COPILOT) && r.commit?.oid === head);
}

/**
 * At least one person whose latest verdict is APPROVED. A later COMMENTED
 * review is not a verdict and leaves the approval standing; a later
 * CHANGES_REQUESTED or DISMISSED replaces it.
 */
export function humanApproved(doc: PrDoc): boolean {
  const author = login(doc);
  const latest = new Map<string, string>();
  for (const r of doc.reviews ?? []) {
    const who = login(r);
    const state = (r.state ?? "").toUpperCase();
    if (!who || who === author || isBot(who) || !VERDICTS.has(state)) continue;
    if ((r.body ?? "").includes(REVIEW_MARKER)) continue; // agent-dev's own reviewer
    latest.set(who, state);
  }
  return [...latest.values()].includes("APPROVED");
}

function checksOf(rollup: PrDoc["statusCheckRollup"]): [MergeCheck["checks"], string[]] {
  const failed: string[] = [];
  const pending: string[] = [];
  for (const run of rollup ?? []) {
    const name = String(run.name ?? run.context ?? "check");
    const conclusion = String(run.conclusion ?? run.state ?? "").toUpperCase();
    const status = String(run.status ?? "").toUpperCase();
    if (FAILED.has(conclusion)) failed.push(name);
    else if (["", "PENDING", "EXPECTED"].includes(conclusion) && status !== "COMPLETED") pending.push(name);
  }
  if (failed.length) return ["failure", failed];
  if (pending.length) return ["pending", pending];
  return [rollup?.length ? "success" : "none", []];
}

/** What threads and verdicts miss: top-level comments and COMMENTED review bodies, oldest first. */
function notesOf(doc: PrDoc): Note[] {
  const rows: Array<[{ id?: string; author?: { login?: string }; body?: string }, string]> = [
    ...(doc.comments ?? []).map((c) => [c, c.createdAt ?? ""] as [typeof c, string]),
    ...(doc.reviews ?? []).filter((r) => (r.state ?? "").toUpperCase() === "COMMENTED").map((r) => [r, r.submittedAt ?? ""] as [PrReview & { id?: string }, string]),
  ];
  return rows
    .filter(([r]) => (r.body ?? "").trim())
    .map(([r, at]) => ({ id: String(r.id ?? ""), author: r.author?.login ?? "?", at, body: trim(r.body ?? "") }))
    .sort((a, b) => a.at.localeCompare(b.at));
}

export function classify(doc: PrDoc, threads: ReviewThread[] = [], opts: GateOptions = {}): MergeCheck {
  const now = opts.now ?? Date.now();
  const [checks, names] = checksOf(doc.statusCheckRollup);
  const mss = (doc.mergeStateStatus ?? "UNKNOWN").toUpperCase();
  const conflict = mss === "DIRTY" || mss === "BEHIND" || (doc.mergeable ?? "").toUpperCase() === "CONFLICTING";
  const approved = humanApproved(doc);
  const copilot = copilotReviewedHead(doc);
  const base = {
    approved,
    copilot,
    checks,
    conflict,
    url: doc.url ?? "",
    title: doc.title ?? "",
    head: doc.headRefOid ?? "",
    waitingMinutes: 0,
    threads: [...threads],
    notes: notesOf(doc),
    requests: [] as string[],
  };
  const out = (state: GateState, detail: string, over: Partial<MergeCheck> = {}): MergeCheck => ({ ...base, state, detail, ...over });
  const state = (doc.state ?? "").toUpperCase();

  if (state === "MERGED" || doc.mergedAt) return out("merged", "merged");
  if (state === "CLOSED") return out("closed", "closed without merging");
  if (doc.isDraft) return out("changes-requested", "PR is a draft: mark it ready for review");
  if (conflict) return out("conflict", mss === "BEHIND" ? "branch is behind its base: update it" : "merge conflict with the base branch");
  if (checks === "failure") return out("checks-failed", `failing checks: ${names.join(", ")}`);
  if ((doc.reviewDecision ?? "").toUpperCase() === "CHANGES_REQUESTED") {
    const standing = (doc.latestReviews ?? [])
      .filter((r) => (r.state ?? "").toUpperCase() === "CHANGES_REQUESTED")
      .sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""));
    const asks = standing.map((r) => `${r.author?.login ?? "?"}: ${trim(r.body ?? "")}`);
    const requests = standing.map((r) => r.id || `${login(r)}@${r.submittedAt ?? ""}`);
    return out("changes-requested", asks.length ? `changes requested -- ${asks.join("; ")}` : "changes requested", { requests });
  }
  if (threads.length) return out("threads-open", `${threads.length} unresolved review thread${threads.length === 1 ? "" : "s"}`);
  if ((opts.requireCopilot ?? true) && !copilot) {
    const headAt = (doc.commits ?? []).find((c) => c.oid === doc.headRefOid)?.committedDate ?? doc.commits?.at(-1)?.committedDate;
    const since = headAt ? Math.max(0, Math.floor((now - Date.parse(headAt)) / 60_000)) : 0;
    return out("waiting-copilot", `waiting on Copilot's review of ${base.head.slice(0, 7) || "the head commit"}`, { waitingMinutes: since });
  }
  if (!approved) return out("waiting-human", "waiting on a person's approval");
  if (mss === "CLEAN") return out("mergeable", "Copilot reviewed, a person approved, checks green");
  if (checks === "pending") return out("waiting-checks", `checks pending: ${names.join(", ")}`);
  if (mss === "BLOCKED") {
    return out(
      "rule-blocked",
      "Copilot reviewed, a person approved and checks are green, but a branch rule still blocks the merge (for example a required reviewer count or a code-owner review)",
    );
  }
  return out("waiting-checks", `waiting on GitHub (${mss.toLowerCase()})`);
}

/** The project's `gh pr merge` flags, for every merge agent-dev makes. */
export function mergeFlags(repo: RepoConfig): string[] {
  return [`--${repo.merge_method}`, ...(repo.delete_branch ? ["--delete-branch"] : [])];
}

export async function mergeCheck(repo: RepoConfig, pr: number, host: PrHost, now?: number): Promise<MergeCheck> {
  const ghRepo = repo.review?.repo;
  if (!ghRepo) throw new ConfigError(`repo '${repo.id}' has no [repo.review] github repo; cannot check PR ${pr}`);
  const doc = (await host.view(ghRepo, pr)) as PrDoc;
  // Open PRs only: a failed thread read must never stop a merged or closed PR from freeing its slot.
  const open = (doc.state ?? "").toUpperCase() === "OPEN" && !doc.mergedAt;
  return classify(doc, open ? await host.threads(ghRepo, pr) : [], { requireCopilot: repo.require_copilot, now });
}

export interface CmdMergeCheckDeps {
  loadRepos: () => RepoConfig[];
  host: PrHost;
  print: (s: string) => void;
  warn: (s: string) => void;
  now?: () => number;
}

/** `merge-check <repo-id> <pr>`: 0 mergeable, 1 not yet (or already merged or closed), 2 failed. */
export async function cmdMergeCheck(argv: string[], deps: CmdMergeCheckDeps): Promise<number> {
  if (argv.length !== 2 || !/^\d+$/.test(argv[1]!)) {
    deps.warn("usage: agent-dev merge-check <repo-id> <pr>");
    deps.warn(`states: ${STATES.join(", ")}`);
    return 2;
  }
  let mc: MergeCheck;
  try {
    const repo = repoById(deps.loadRepos(), argv[0]!);
    mc = await mergeCheck(repo, Number(argv[1]), deps.host, deps.now?.());
  } catch (err) {
    if (!(err instanceof RunError || err instanceof ConfigError)) throw err;
    deps.warn(`merge check failed: ${err.message}`);
    return 2;
  }
  deps.print(JSON.stringify(mc, null, 1));
  return mc.state === "mergeable" ? 0 : 1;
}

export async function realMergeCheckDeps(): Promise<CmdMergeCheckDeps> {
  const path = await userConfigPath();
  return { loadRepos: () => load(path), host: new GitHubPrs(), print: console.log, warn: console.error };
}
