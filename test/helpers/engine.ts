// An engine Env for tests: real files and real git, fake herdr, board and GitHub.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyJob, type BoardSource, type ClaimToken, type CloseInfo, type Job } from "../../src/boards/types.ts";
import type { RepoConfig } from "../../src/config/schema.ts";
import { git, ROOT, type Env, type Terminal } from "../../src/engine/env.ts";
import type { MergeCheck } from "../../src/prs/merge-gate.ts";
import type { PrHost, PrRow, ReviewThread } from "../../src/prs/types.ts";
import { State } from "../../src/state/slots.ts";
import { repoConfig, SRC } from "./repo.ts";

export type Calls = Array<[string, ...unknown[]]>;

export class FakeTerminal implements Terminal {
  calls: Calls = [];
  live = new Set<string>(["w1"]);
  panes = new Set<string>(["w1:p1"]);
  next = 2;
  fail: Record<string, Error> = {};
  private hit(name: string, ...args: unknown[]) {
    this.calls.push([name, ...args]);
    if (this.fail[name]) throw this.fail[name];
  }
  async workspaceIds() {
    this.hit("workspaceIds");
    return new Set(this.live);
  }
  async paneIds() {
    this.hit("paneIds");
    return new Set(this.panes);
  }
  async createWorkspace(label: string, cwd: string): Promise<[string, string | null]> {
    this.hit("createWorkspace", label, cwd);
    this.live.add("w9");
    return ["w9", "w9:p1"];
  }
  async placePane(workspace: string, cwd: string, workers: Set<string>, root?: string | null) {
    this.hit("placePane", workspace, cwd, [...workers], root ?? null);
    const id = `${workspace}:p${this.next++}`;
    this.panes.add(id);
    return id;
  }
  async startAgent(name: string, pane: string, args: string[]) {
    this.hit("startAgent", name, pane, args);
  }
  async renamePane(pane: string, label: string) {
    this.hit("renamePane", pane, label);
  }
  async promptAgent(name: string, text: string) {
    this.hit("promptAgent", name, text);
  }
  async closePane(pane: string) {
    this.hit("closePane", pane);
    this.panes.delete(pane);
  }
  async waitPaneGone(pane: string) {
    this.hit("waitPaneGone", pane);
    return !this.panes.has(pane);
  }
  async reportMetadata(workspace: string, tokens: Record<string, string>) {
    this.hit("reportMetadata", workspace, tokens);
  }
  named(name: string) {
    return this.calls.filter((c) => c[0] === name);
  }
}

export class FakeBoard implements BoardSource {
  readonly kind = "ado" as const;
  calls: Calls = [];
  ready: Job[] = [];
  notReady: Job[] = [];
  stateOf = new Map<string, { type: string; state: string }>();
  checks = new Map<string, { type: string; claim: string | null; close: string | null }>();
  fail: Record<string, Error> = {};
  private async hit(name: string, ...args: unknown[]) {
    this.calls.push([name, ...args]);
    if (this.fail[name]) throw this.fail[name];
  }
  async fetchReady() {
    await this.hit("fetchReady");
    return this.ready;
  }
  async fetchNotReady() {
    await this.hit("fetchNotReady");
    return this.notReady;
  }
  async states(_s: unknown, ids: string[]) {
    await this.hit("states", ids);
    return new Map([...this.stateOf].filter(([k]) => ids.includes(k)));
  }
  async promote(_r: RepoConfig, _s: unknown, id: string) {
    await this.hit("promote", id);
  }
  async claim(_r: RepoConfig, _s: unknown, id: string): Promise<ClaimToken> {
    await this.hit("claim", id);
    return { itemId: Number(id), previousState: "Committed", previousTags: [], how: "state" };
  }
  async handBack(_r: RepoConfig, _s: unknown, token: ClaimToken) {
    await this.hit("handBack", token.itemId);
  }
  async close(_r: RepoConfig, _s: unknown, id: string, info: CloseInfo) {
    await this.hit("close", id, info);
  }
  async restoreReady(_r: RepoConfig, _s: unknown, id: string) {
    await this.hit("restoreReady", id);
  }
  async comment(_s: unknown, id: string, text: string) {
    await this.hit("comment", id, text);
  }
  async tag(_s: unknown, id: string, name: string) {
    await this.hit("tag", id, name);
  }
  async untag(_s: unknown, id: string, name: string) {
    await this.hit("untag", id, name);
  }
  async checkMoves(_r: RepoConfig, _s: unknown, id: string) {
    await this.hit("checkMoves", id);
    return this.checks.get(id) ?? { type: this.ready.find((j) => j.id === id)?.type ?? "Bug", claim: null, close: null };
  }
  itemRef(id: string) {
    return `AB#${id}`;
  }
  named(name: string) {
    return this.calls.filter((c) => c[0] === name);
  }
}

/** A PR host whose answers each test sets: a gate state per PR, open PRs, a viewer. */
export class FakePrs implements PrHost {
  calls: Calls = [];
  views = new Map<number, Record<string, unknown>>();
  threadsOf = new Map<number, ReviewThread[]>();
  filesOf = new Map<number, Array<{ path: string; additions: number }>>();
  open: PrRow[] = [];
  branchPr = new Map<string, number>();
  me = "me-user";
  fail: Record<string, Error> = {};
  private hit(name: string, ...args: unknown[]) {
    this.calls.push([name, ...args]);
    if (this.fail[name]) throw this.fail[name];
  }
  async viewer() {
    this.hit("viewer");
    return this.me;
  }
  async openPrs() {
    this.hit("openPrs");
    return this.open;
  }
  async prForBranch(_r: string, branch: string) {
    this.hit("prForBranch", branch);
    return this.branchPr.get(branch) ?? null;
  }
  async view(_r: string, pr: number) {
    this.hit("view", pr);
    const v = this.views.get(pr);
    if (!v) throw new Error(`no view for PR ${pr}`);
    return v;
  }
  async threads(_r: string, pr: number, opts?: { includeResolved?: boolean }) {
    this.hit("threads", pr, ...(opts ? [opts] : []));
    const all = this.threadsOf.get(pr) ?? [];
    return opts?.includeResolved ? all : all.filter((t) => !t.resolved);
  }
  async merge(_r: string, pr: number, flags: string[]) {
    this.hit("merge", pr, flags);
    // As on GitHub: once merged, the PR reads as merged.
    const v = this.views.get(pr);
    if (v) this.views.set(pr, { ...v, state: "MERGED" });
  }
  async files(_r: string, pr: number) {
    this.hit("files", pr);
    return this.filesOf.get(pr) ?? [];
  }
  async requestCopilot(_r: string, pr: number) {
    this.hit("requestCopilot", pr);
  }
  async reviewQueue() {
    this.hit("reviewQueue");
    return [];
  }
  named(name: string) {
    return this.calls.filter((c) => c[0] === name);
  }
}

export const COPILOT_LOGIN = "copilot-pull-request-reviewer";

/** A PR view the gate reads as `state`. */
export function prView(state: MergeCheck["state"] | "approved-green", over: Record<string, unknown> = {}): Record<string, unknown> {
  const head = "h1";
  const passing = {
    state: "OPEN",
    isDraft: false,
    author: { login: "me-user" },
    headRefOid: head,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    statusCheckRollup: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviews: [
      { author: { login: COPILOT_LOGIN }, state: "COMMENTED", commit: { oid: head }, body: "", submittedAt: "2026-12-07T10:00:00Z" },
      { author: { login: "kamal" }, state: "APPROVED", commit: { oid: head }, body: "", submittedAt: "2026-12-07T10:05:00Z" },
    ],
    comments: [],
    commits: [{ oid: head, committedDate: "2026-12-07T09:00:00Z" }],
    url: "https://github.com/o/r/pull/1",
    title: "T",
  };
  const by: Record<string, Record<string, unknown>> = {
    mergeable: {},
    "approved-green": {},
    merged: { state: "MERGED" },
    closed: { state: "CLOSED" },
    conflict: { mergeStateStatus: "DIRTY" },
    "checks-failed": { statusCheckRollup: [{ name: "build", conclusion: "FAILURE" }] },
    "changes-requested": { reviewDecision: "CHANGES_REQUESTED" },
    "threads-open": {},
    "waiting-copilot": { reviews: [passing.reviews[1]] },
    "waiting-human": { reviews: [passing.reviews[0]] },
    "waiting-checks": { mergeStateStatus: "BLOCKED", statusCheckRollup: [{ name: "build", status: "IN_PROGRESS", conclusion: "" }] },
    "rule-blocked": { mergeStateStatus: "BLOCKED" },
  };
  return { ...passing, ...by[state], ...over };
}

export interface Harness {
  env: Env & { lines: string[]; errors: string[]; spawned: string[][] };
  term: FakeTerminal;
  board: FakeBoard;
  prs: FakePrs;
  repo: RepoConfig;
  tmp: string;
  origin: string;
}

async function must(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
}
export { must as gitMust };

/** A repo checkout with a bare origin holding `main`, and an Env around it. */
export async function harness(opts: { project?: string; user?: string; pick?: string } = {}): Promise<Harness> {
  const tmp = mkdtempSync(join(tmpdir(), "agent-dev-engine-"));
  const origin = join(tmp, "origin.git");
  const checkout = join(tmp, "repo");
  mkdirSync(checkout);
  await must(tmp, ["init", "-q", "--bare", "-b", "main", origin]);
  await must(checkout, ["init", "-q", "-b", "main"]);
  writeFileSync(join(checkout, "README.md"), "hi\n");
  await must(checkout, ["add", "README.md"]);
  await must(checkout, ["commit", "-q", "-m", "first"]);
  await must(checkout, ["remote", "add", "origin", origin]);
  await must(checkout, ["push", "-q", "-u", "origin", "main"]);

  const repo = repoConfig({ ...opts, user: `${opts.user ?? ""}` });
  repo.path = checkout.split("\\").join("/");
  repo.claim_command = [];
  repo.close_command = [];
  const stateDir = join(tmp, "state");
  const term = new FakeTerminal();
  const board = new FakeBoard();
  const prs = new FakePrs();
  const lines: string[] = [];
  const errors: string[] = [];
  const spawned: string[][] = [];
  const env = {
    state: new State(stateDir),
    term,
    prs,
    boardFor: () => board,
    git,
    spawn: (args: string[]) => void spawned.push(args),
    log: (l: string) => void errors.push(l),
    say: (l: string) => void lines.push(l),
    now: () => new Date("2026-12-07T12:00:00Z"),
    dirs: { state: stateDir, config: join(tmp, "cfg") },
    root: ROOT,
    lines,
    errors,
    spawned,
  };
  return { env, term, board, prs, repo, tmp, origin };
}

export function job(id: string, over: Partial<Job> = {}): Job {
  return emptyJob({ id, repo: "r", title: `Item ${id}`, type: "Bug", state: "Committed", url: `https://x/${id}`, origin: SRC, ...over });
}
