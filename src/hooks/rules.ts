// The rules a machine can check, so they live here and not in skill prose.

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { tokens } from "./shlex.ts";

// A git call: optional quotes or .exe, then global options (-c k=v, -C dir, --x[=v]) before the verb.
const G = String.raw`(?<![\w.-])["']?git(?:\.exe)?["']?(?:\s+(?:-[cC]\s+\S+|--[\w-]+(?:=\S+)?))*\s+`;
const A = String.raw`[^;&|\n]*?`; // the rest of one command, never past ; & | or a newline
const E = String.raw`(?=[\s;&|)'"]|$)`; // where a flag ends
const V = String.raw`[^\s;&|)'"]`; // one character of a flag value
const MERGE_ONLY = "pull requests merge through `gh pr merge` and its gate only";

export const NEVER: Array<[RegExp, string]> = [
  [new RegExp(`${G}push\\b${A}\\s(?:--force(?:-with-lease(?:=${V}*)?)?|-[a-zA-Z]*f[a-zA-Z]*|\\+${V}+)${E}`), "force-push is never allowed"],
  [new RegExp(`${G}(?:add|stage)\\b${A}\\s(?:-[a-zA-Z]*A[a-zA-Z]*|--all|\\.|\\./|:/|\\*)${E}`), "stage named paths, never -A/--all/./*"],
  [new RegExp(`${G}reset\\b${A}\\s--hard${E}`), "git reset --hard discards work"],
  [/\baz\s+repos\s+pr\s+update\b[^;&|\n]*--status[\s=]+["']?completed\b/i, MERGE_ONLY],
  [/\bgh\s+api\b[^;&|\n]*\/merge\b/, MERGE_ONLY],
  [/\bgh\s+api\b[\s\S]*\bmergePullRequest\b/, MERGE_ONLY],
];

/** `gh pr [flags] merge [args]`, one match per merge in the command. */
export const MERGE = /\bgh\s+pr((?:\s+-[^\s;&|]+(?:\s+[^\s;&|-][^\s;&|]*)?)*?)\s+merge\b([^;&|\n]*)/g;
export const PR_CREATE = /\bgh\s+pr\s+create\b/;
/**
 * A `gh api` call that writes to a PR's reviews: what it sends, and whether it
 * is the one allowed shape, a POST of a whole review to `pulls/<n>/reviews`
 * from a file. Null when the command writes no review (reading them is fine).
 */
export function reviewWrite(cmd: string): { input: string | null; whole: boolean } | null {
  const toks = tokens(cmd);
  for (let i = 0; i < toks.length - 1; i++) {
    if (toks[i] !== "gh" || toks[i + 1] !== "api") continue;
    let end = i + 2;
    while (end < toks.length && !/^[;&|()]+$/.test(toks[end]!)) end++;
    const args = toks.slice(i + 2, end);
    const endpoint = args.find((a) => /\bpulls\/\d+\/reviews\b/.test(a));
    if (!endpoint) continue;
    let input: string | null = null;
    let write = false;
    for (let j = 0; j < args.length; j++) {
      const a = args[j]!;
      if (a === "--input") [input, write] = [args[j + 1] ?? "", true];
      else if (a.startsWith("--input=")) [input, write] = [a.slice(8), true];
      else if (/^(-f|-F|--field|--raw-field)$/.test(a) || /^(--field|--raw-field)=|^-[fF]./.test(a)) write = true;
      else if (a === "-X" || a === "--method") write ||= (args[j + 1] ?? "").toUpperCase() !== "GET";
      else if (/^(-X|--method=)/.test(a)) write ||= a.replace(/^(-X|--method=)/, "").toUpperCase() !== "GET";
    }
    if (write) return { input, whole: /\bpulls\/\d+\/reviews\/?$/.test(endpoint.replace(/[?#].*$/, "")) };
  }
  return null;
}

/** Why review.json would post findings that are not line comments, or null. */
export function reviewProblem(text: string, marker: string): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return `it is not JSON: ${(err as Error).message}`;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return "it must be one JSON object";
  const r = doc as Record<string, unknown>;
  if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(String(r.event))) return '"event" must be "APPROVE", "REQUEST_CHANGES" or "COMMENT", as your brief says';
  const body = typeof r.body === "string" ? r.body : "";
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== marker) return `"body" must start with the marker line ${marker}`;
  const verdict = /^Verdict:\s*(approve|changes requested)$/i.exec(lines[1] ?? "")?.[1]?.toLowerCase();
  if (!verdict) return '"body" must have "Verdict: approve" or "Verdict: changes requested" on the line after the marker';
  if (lines.length > 2) return '"body" holds only the marker and the verdict: put each finding in "comments", on its line';
  const comments = r.comments === undefined ? [] : r.comments;
  if (!Array.isArray(comments)) return '"comments" must be a list';
  if (verdict === "approve" && r.event === "REQUEST_CHANGES") return 'an approval cannot have "event": "REQUEST_CHANGES"';
  if (verdict === "approve" && comments.length) return 'an approval has no "comments": a finding means changes requested';
  if (verdict === "changes requested" && !comments.length) return 'changes requested needs at least one entry in "comments", one per finding';
  for (const [i, c] of comments.entries()) {
    const o = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
    const at = `"comments" entry ${i + 1}`;
    if (typeof o.path !== "string" || !o.path) return `${at} needs "path", the file it is about`;
    if (!Number.isInteger(o.line) || (o.line as number) < 1) return `${at} needs "line", a changed line's number in the PR's version of the file`;
    if (typeof o.body !== "string" || !o.body.trim()) return `${at} needs "body", what is wrong and what would satisfy it`;
  }
  return null;
}

/** A reviewer's findings outside line comments: a change request or a comment review, or a PR comment. No thread to resolve. */
export const FINDINGS_WITHOUT_THREADS = /\bgh\s+pr\s+(?:review\b[^;&|\n]*\s(?:--request-changes|-r|--comment|-c)(?=[\s=]|$)|comment\b)/;
const PR_URL = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/;
// `.agent-dev/` holds the job's files; the worker may write only outcome.json there.
// `.agent-dev.toml`, the project's policy file, is a different name and stays readable.
export const JOB_REF = /\.agent-dev(?:[\\/](?!outcome\.json\b)|(?=[\s'";&|)]|$))/;

const WIN = process.platform === "win32";

function isUnc(p: string): boolean {
  return p.startsWith("\\\\") || p.startsWith("//");
}

/** An absolute path for `raw`, relative to `cur`. Never touches the network: a UNC path is only normalised. */
export function resolvePath(raw: string, cur: string): string {
  if (isUnc(raw)) return normalize(raw);
  let p = raw;
  if (WIN) p = p.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:"); // Git Bash spells C:\ as /c/
  const full = resolve(cur, p);
  // A file not written yet has no real path: resolve the nearest folder that exists, so
  // its links (macOS /var -> /private/var, or a link out of the worktree) count too.
  const rest: string[] = [];
  for (let dir = full; ; dir = dirname(dir)) {
    try {
      return join(realpathSync.native(dir), ...rest);
    } catch {
      if (dirname(dir) === dir) return full;
      rest.unshift(basename(dir));
    }
  }
}

/** True when `child` is `parent` or inside it. Windows paths ignore case. */
export function within(child: string, parent: string): boolean {
  const norm = (p: string) => (WIN ? normalize(p).toLowerCase() : normalize(p));
  if (isUnc(child) !== isUnc(parent)) return false;
  const rel = relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** An absolute or `..`-leading word: the shapes that can leave the worktree. */
function pathlike(tok: string): boolean {
  if (!tok || tok.includes("://") || tok.startsWith("/dev/")) return false;
  // A lone leading backslash is a regex escape (\bfoo), not a path; a UNC path (\\host\share) is.
  return tok.startsWith("..") || tok.startsWith("/") || tok.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(tok);
}

/**
 * Why a Bash command reaches outside the worktree, or null. `cd` and `pushd`
 * move the folder later relative paths resolve from, so a chain like
 * `cd .. && cd ..` is followed. A target it cannot follow (empty, ~, $VAR, -)
 * is denied.
 */
export function pathProblem(cmd: string, wt: string, base: string): string | null {
  const toks = tokens(cmd);
  let cur = base;
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    if (tok === "cd" || tok === "pushd") {
      const next = toks[i + 1] ?? "";
      if (!next || /^[;&|()<>]+$/.test(next) || "~$-".includes(next[0]!)) {
        return `\`${tok} ${next}\`: cd only into a path inside your worktree ${wt}`;
      }
      cur = resolvePath(next, cur);
      if (!within(cur, wt)) return `${next} is outside your worktree ${wt}`;
      i++;
      continue;
    }
    const eq = tok.indexOf("=");
    for (const cand of [tok, eq >= 0 ? tok.slice(eq + 1) : ""]) {
      if (pathlike(cand) && !within(resolvePath(cand, cur), wt)) return `${cand} is outside your worktree ${wt}`;
    }
  }
  return null;
}

/**
 * Every PR the command merges, or a reason to deny. As `gh pr merge` reads
 * it: the first non-flag word (digits or a PR URL) names the PR, else the
 * slot's PR. Any other word is denied, as is any repo other than the slot's.
 */
export function mergeTargets(cmd: string, reviewRepo: string, slotPr: number | null): { prs: number[]; why: string } {
  const want = reviewRepo.toLowerCase();
  const prs: number[] = [];
  for (const m of cmd.matchAll(MERGE)) {
    const toks = `${m[1]} ${m[2]}`.split(/\s+/).filter(Boolean).map((t) => t.replace(/^["']+|["']+$/g, ""));
    let pr: number | null = null;
    const repos: string[] = [];
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i]!;
      if (tok === "-R" || tok === "--repo") repos.push(toks[++i] ?? "");
      else if (tok.startsWith("--repo=")) repos.push(tok.slice("--repo=".length));
      else if (tok.startsWith("-R") && tok.length > 2) repos.push(tok.slice(2));
      else if (tok.startsWith("-") || pr !== null) continue;
      else if (/^\d+$/.test(tok)) pr = Number(tok);
      else {
        const url = PR_URL.exec(tok);
        if (!url) return { prs: [], why: `cannot tell which PR '${tok}' is: put the PR number right after \`gh pr merge\`` };
        repos.push(url[1]!);
        pr = Number(url[2]);
      }
    }
    for (const repo of repos) {
      if (repo.toLowerCase() !== want) return { prs: [], why: `${repo || "an empty repo"} is not this slot's repo ${want || "(none recorded)"}` };
    }
    const target = pr ?? slotPr;
    if (!target) return { prs: [], why: "no pull request is recorded for this slot yet" };
    prs.push(target);
  }
  return { prs, why: "" };
}
