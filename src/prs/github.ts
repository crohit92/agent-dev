// GitHub pull requests through the `gh` CLI. Auth is whatever `gh` is signed
// in with, so no token or credential ever lives in agent-dev's config.

import { emptyJob, SourceError, type Job } from "../boards/types.ts";
import type { Review } from "../config/schema.ts";
import { RunError, run, type Runner } from "../util/run.ts";
import { oneLine } from "../util/scrub.ts";
import type { PrHost, PrReview, PrRow, ReviewThread } from "./types.ts";

export const PR_VIEW_FIELDS = [
  "number",
  "state",
  "isDraft",
  "author",
  "reviewDecision",
  "mergeable",
  "mergeStateStatus",
  "statusCheckRollup",
  "latestReviews",
  "reviews",
  "comments",
  "commits",
  "changedFiles",
  "mergedAt",
  "headRefName",
  "headRefOid",
  "url",
  "title",
].join(",");
const PR_LIST_FIELDS = "number,title,author,isDraft,reviewDecision,mergeable,headRefName,headRefOid,url,state,reviews";
const SCOPE_HINT = "gh needs more scopes: run gh auth refresh -s project";

const THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved path line originalLine comments(first: 1) { nodes { author { login } body } } }
      }
    }
  }
}`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const get = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), v);

function hinted(msg: string, types = ""): string {
  return `${msg} ${types}`.toLowerCase().includes("scope") ? `${msg} (${SCOPE_HINT})` : msg;
}

function split(repo: string): [string, string] {
  const [owner, name, more] = repo.split("/");
  if (!owner || !name || more !== undefined) throw new SourceError(`repo must be owner/name, got '${repo}'`);
  return [owner, name];
}

export function prNumberFromOutput(text: string): number | null {
  const m = /\/pull\/(\d+)/.exec(text ?? "");
  return m ? Number(m[1]) : null;
}

export class GitHubPrs implements PrHost {
  private login: string | null = null;

  constructor(private readonly runner: Runner = run) {}

  private async gh(argv: string[]): Promise<string> {
    let res;
    try {
      res = await this.runner(["gh", ...argv]);
    } catch (err) {
      throw new SourceError(err instanceof RunError ? err.message : String(err));
    }
    if (res.code !== 0) {
      throw new SourceError(hinted(`gh ${argv.slice(0, 2).join(" ")} exited ${res.code}: ${(res.stderr || res.stdout).trim()}`));
    }
    return res.stdout;
  }

  private async json(argv: string[]): Promise<unknown> {
    const out = await this.gh(argv);
    try {
      return JSON.parse(out);
    } catch {
      throw new SourceError(`gh returned non-JSON: ${out.slice(0, 200).replace(/\n/g, " ")}`);
    }
  }

  private async graphql(query: string, vars: Record<string, string | number>): Promise<Obj> {
    const argv = ["api", "graphql", "-f", `query=${query}`];
    // -F types a number as Int; -f keeps a string a string.
    for (const [k, v] of Object.entries(vars)) argv.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
    const doc = await this.json(argv);
    if (!isObj(doc)) throw new SourceError("gh graphql: not an object");
    if (Array.isArray(doc.errors) && doc.errors.length) {
      const errs = doc.errors as Obj[];
      const messages = errs.map((e) => String(e.message ?? JSON.stringify(e))).join("; ");
      throw new SourceError(hinted(`gh graphql: ${messages}`, errs.map((e) => String(e.type ?? "")).join(" ")));
    }
    return isObj(doc.data) ? doc.data : {};
  }

  /** The signed-in account, read once. A failure is not remembered: the next call asks again. */
  async viewer(): Promise<string> {
    if (this.login) return this.login;
    const login = get(await this.graphql("query { viewer { login } }", {}), "viewer", "login");
    if (typeof login !== "string" || !login) throw new SourceError("gh graphql: viewer has no login");
    this.login = login;
    return login;
  }

  async view(repo: string, pr: number): Promise<Obj> {
    const doc = await this.json(["pr", "view", String(pr), "--repo", repo, "--json", PR_VIEW_FIELDS]);
    if (!isObj(doc)) throw new SourceError(`gh pr view ${pr}: not an object`);
    return doc;
  }

  async threads(repo: string, pr: number, opts: { includeResolved?: boolean } = {}): Promise<ReviewThread[]> {
    const [owner, name] = split(repo);
    const out: ReviewThread[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    // Every page: one open thread past the first hundred must still block the merge.
    for (let page = 0; page < 50; page++) {
      const data = await this.graphql(THREADS_QUERY, { owner, name, number: pr, ...(cursor ? { cursor } : {}) });
      const nodes = get(data, "repository", "pullRequest", "reviewThreads", "nodes");
      for (const n of Array.isArray(nodes) ? nodes.filter(isObj) : []) {
        const resolved = n.isResolved === true;
        if (resolved && !opts.includeResolved) continue;
        const first = get(n, "comments", "nodes");
        const c = Array.isArray(first) && isObj(first[0]) ? first[0] : {};
        const line = n.line ?? n.originalLine; // an outdated thread keeps only its original line
        out.push({
          id: String(n.id ?? ""),
          path: String(n.path ?? ""),
          line: typeof line === "number" ? line : null,
          author: String(get(c, "author", "login") ?? "?"),
          body: String(c.body ?? ""),
          resolved,
        });
      }
      const info = get(data, "repository", "pullRequest", "reviewThreads", "pageInfo");
      if (!isObj(info) || info.hasNextPage !== true) return out;
      const next = info.endCursor;
      if (typeof next !== "string" || !next || seen.has(next)) throw new SourceError(`PR ${pr}: review thread pages do not advance`);
      seen.add(next);
      cursor = next;
    }
    throw new SourceError(`PR ${pr}: more than 5,000 review threads`);
  }

  async openPrs(repo: string): Promise<PrRow[]> {
    const rows = await this.json(["pr", "list", "--repo", repo, "--state", "open", "--limit", "200", "--json", "number,author,isDraft,headRefOid,reviews"]);
    if (!Array.isArray(rows)) throw new SourceError("gh pr list: not a list");
    return rows.filter(isObj) as unknown as PrRow[];
  }

  async prForBranch(repo: string, branch: string): Promise<number | null> {
    const rows = await this.json(["pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--limit", "1", "--json", "number"]);
    const n = Array.isArray(rows) ? get(rows[0], "number") : null;
    return typeof n === "number" && Number.isInteger(n) ? n : null;
  }

  async merge(repo: string, pr: number, flags: string[]): Promise<void> {
    await this.gh(["pr", "merge", String(pr), "--repo", repo, ...flags]);
  }

  /** Every file the PR changes, with its added lines. `gh pr view --json files` stops at 100, so this pages the REST API. */
  async files(repo: string, pr: number): Promise<Array<{ path: string; additions: number }>> {
    const out = await this.gh(["api", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--paginate", "--jq", ".[] | {filename, additions}"]);
    return out
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        let row: { filename?: unknown; additions?: unknown };
        try {
          row = JSON.parse(l);
        } catch {
          throw new SourceError(`gh api pulls/${pr}/files: an unreadable line: ${l.slice(0, 120)}`);
        }
        if (typeof row.filename !== "string" || typeof row.additions !== "number") throw new SourceError(`gh api pulls/${pr}/files: a malformed row: ${l.slice(0, 120)}`);
        return { path: row.filename, additions: row.additions };
      });
  }

  async requestCopilot(repo: string, pr: number): Promise<void> {
    await this.gh(["pr", "edit", String(pr), "--repo", repo, "--add-reviewer", "@copilot"]);
  }

  async reviewQueue(review: Review, repoId: string): Promise<Job[]> {
    const rows = await this.json(["pr", "list", "--repo", review.repo, "--state", "open", "--limit", "200", "--json", PR_LIST_FIELDS]);
    if (!Array.isArray(rows)) throw new SourceError("gh pr list: not a list");
    const me = (await this.viewer()).toLowerCase();
    const jobs: Job[] = [];
    for (const row of rows) {
      if (!isObj(row) || typeof row.number !== "number" || typeof row.title !== "string") {
        throw new SourceError(`gh pr list: a malformed row: ${JSON.stringify(row).slice(0, 120)}`);
      }
      const head = row.headRefOid;
      const reviews = (Array.isArray(row.reviews) ? row.reviews : []) as PrReview[];
      const mine = (r: PrReview) => (r.author?.login ?? "").toLowerCase() === me;
      if (head && reviews.some((r) => mine(r) && r.commit?.oid === head)) continue; // reviewed at this head
      const author = String(get(row, "author", "login") ?? "");
      if (author.toLowerCase() === me) continue; // my own: someone else reviews it
      // My earlier comments still open: the author has not answered them, and a new review would repeat them.
      const mineOpen = (await this.threads(review.repo, row.number)).filter((t) => t.author.toLowerCase() === me);
      if (mineOpen.length) continue;
      jobs.push(
        emptyJob({
          id: String(row.number),
          repo: repoId,
          kind: "pr",
          title: oneLine(row.title),
          url: String(row.url ?? ""),
          state: String(row.state ?? ""),
          author,
          branch: String(row.headRefName ?? ""),
          origin: review,
        }),
      );
    }
    return jobs;
  }
}
