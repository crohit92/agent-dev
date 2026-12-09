// One entry point for every Claude Code hook a worker runs under.
//
// PreToolUse fails CLOSED: an error there is a deny, because an unchecked
// command is not allowed. Every other event fails OPEN: an agent-dev bug must
// never wedge a worker.
//
// Hooks run inside the worker's Claude session, where herdr's folder
// variables are unset; the slot file carries both, and they are exported first.

import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MergeCheck } from "../prs/merge-gate.ts";
import { prNumberFromOutput } from "../prs/github.ts";
import { JOB_DIR } from "../state/slots.ts";
import { FINDINGS_WITHOUT_THREADS, JOB_REF, MERGE, mergeTargets, NEVER, pathProblem, PR_CREATE, resolvePath, reviewProblem, reviewWrite, within } from "./rules.ts";
import { REVIEW_MARKER } from "../prs/types.ts";

/** slot.json, as dispatch writes it into the worktree. */
export interface SlotDoc {
  repo: string;
  jobId: string;
  kind: "issue" | "review";
  title: string;
  url: string;
  index: number;
  uxPort: number;
  mockPort: number;
  agent: string;
  worktree: string;
  branch: string;
  pr: number | null;
  origin: Record<string, unknown>;
  stateDir: string;
  configDir: string;
  skill: string;
  reviewRepo: string;
  decisionTag: string;
  itemRef: string;
}

/** What the hooks reach outside the worktree for. Tests pass fakes. */
export interface HookDeps {
  mergeCheck(doc: SlotDoc, pr: number): Promise<MergeCheck>;
  setPr(doc: SlotDoc, pr: number): Promise<void>;
  renamePane(doc: SlotDoc, label: string): Promise<void>;
  /** Starts a sweep in its own detached process: it closes this pane and removes this worktree. */
  sweep(doc: SlotDoc): Promise<void>;
  comment(doc: SlotDoc, text: string): Promise<void>;
  prView(repo: string, pr: number): Promise<Record<string, unknown>>;
  viewer(): Promise<string>;
  git(cwd: string, args: string[]): Promise<string | null>;
}

type Payload = Record<string, any>;
type Out = Record<string, unknown> | null;
type Env = Record<string, string | undefined>;

const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const OUTCOMES = "pr-opened, blocked, needs-decision, done, failed";

class BrokenSlot extends Error {
  override name = "BrokenSlot";
}

/** The nearest `.agent-dev/` at or above `cwd`. Null: no job here (a person's own session). */
export function findSlot(cwd: string): { doc: SlotDoc; wt: string } | null {
  let here = resolvePath(cwd || ".", process.cwd());
  for (;;) {
    const dir = join(here, JOB_DIR);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      isDir = false;
    }
    if (isDir) {
      // A broken slot file is an error, never "no job": a worker must not be able to turn its hooks off by breaking it.
      const f = join(dir, "slot.json");
      let doc: unknown;
      try {
        doc = JSON.parse(readFileSync(f, "utf8"));
      } catch (err) {
        throw new BrokenSlot(`${f}: ${(err as Error).message}`);
      }
      if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new BrokenSlot(`${f} is not a JSON object`);
      return { doc: doc as SlotDoc, wt: here };
    }
    const up = dirname(here);
    if (up === here) return null;
    here = up;
  }
}

const deny = (event: string, reason: string) => ({ hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: reason } });
const context = (event: string, text: string) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });

const outcomeFile = (wt: string) => join(wt, JOB_DIR, "outcome.json");

function readOutcome(wt: string): Record<string, any> {
  try {
    const doc = JSON.parse(readFileSync(outcomeFile(wt), "utf8"));
    return typeof doc === "object" && doc && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

const writeOutcome = (wt: string, doc: unknown) => writeFileSync(outcomeFile(wt), JSON.stringify(doc));

/** The PR and head a prompt recorded: a hook's rewrite keeps them for the Stop hook. */
function prompted(o: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["pr", "head"]) if (k in o) out[k] = o[k];
  return out;
}

type Handler = (event: string, p: Payload, doc: SlotDoc, wt: string, deps: HookDeps) => Promise<Out>;

const onContext: Handler = async (event, _p, doc, wt) => {
  const f = join(wt, JOB_DIR, "brief.md");
  const brief = existsSync(f) ? readFileSync(f, "utf8") : "";
  const state =
    `Slot: ${doc.itemRef} ${doc.title} | worktree ${doc.worktree} | UX_PORT=${doc.uxPort} MOCK_PORT=${doc.mockPort} | ` +
    `PR ${doc.pr ?? "none"} | outcome ${readOutcome(wt).status ?? "missing"}`;
  return context(event, `${brief}\n\n${state}`);
};

const onPre: Handler = async (event, p, doc, wt, deps) => {
  const tool = String(p.tool_name ?? "");
  const input = (p.tool_input ?? {}) as Record<string, unknown>;
  const base = resolvePath(String(p.cwd || wt), wt);
  if (tool === "EnterWorktree") return deny(event, "stay in the worktree you were given");
  if (EDIT_TOOLS.has(tool)) {
    const raw = String(input.file_path ?? input.notebook_path ?? "");
    if (!raw) return null;
    const path = resolvePath(raw, base);
    if (!within(path, wt)) return deny(event, `${raw} is outside your worktree ${wt}`);
    if (within(path, join(wt, JOB_DIR)) && !within(path, outcomeFile(wt))) {
      return deny(event, `${raw} belongs to agent-dev: write only ${JOB_DIR}/outcome.json`);
    }
    return null;
  }
  if (tool !== "Bash") return null;
  const cmd = String(input.command ?? "");
  for (const [pattern, why] of NEVER) if (pattern.test(cmd)) return deny(event, why);
  if (doc.kind === "review" && FINDINGS_WITHOUT_THREADS.test(cmd)) {
    return deny(
      event,
      "post every finding as a line comment, so each is a thread the author resolves: write review.json and post it with " +
        "`gh api .../reviews --input review.json`, as your brief says. agent-dev reviews again only once your threads are " +
        "resolved; a finding in a review body or a PR comment is never resolved, so the next review would repeat it",
    );
  }
  const post = doc.kind === "review" ? reviewWrite(cmd) : null;
  if (post) {
    const how = `post the whole review in one call from a file: \`gh api repos/<owner>/<repo>/pulls/<n>/reviews --input review.json\``;
    if (!post.whole || !post.input || post.input === "-") return deny(event, how);
    const file = resolvePath(post.input, base);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return deny(event, `${post.input} is not there: write review.json at your worktree's root, then ${how}`);
    }
    const problem = reviewProblem(text, REVIEW_MARKER);
    if (problem) return deny(event, `${post.input}: ${problem}. Fix it, then post again`);
  }
  if (JOB_REF.test(cmd)) return deny(event, `the ${JOB_DIR}/ files belong to agent-dev: touch only ${JOB_DIR}/outcome.json`);
  const escape = pathProblem(cmd, wt, base);
  if (escape) return deny(event, escape);
  const { prs, why } = mergeTargets(cmd, doc.reviewRepo ?? "", doc.pr ?? null);
  if (why) return deny(event, why);
  for (const pr of prs) {
    const mc = await deps.mergeCheck(doc, pr);
    if (mc.state !== "mergeable") return deny(event, `PR #${pr} is ${mc.state}: ${mc.detail}`);
  }
  return null;
};

const onPost: Handler = async (_event, p, doc, wt, deps) => {
  const current = readOutcome(wt);
  // A tool ran, so the permission prompt was answered: the worker is working again.
  if (current.status === "blocked" && current.by === "hook") writeOutcome(wt, { ...prompted(current), status: "working" });
  if (p.tool_name !== "Bash") return null;
  const cmd = String(p.tool_input?.command ?? "");
  if (PR_CREATE.test(cmd)) {
    const resp = p.tool_response;
    const stdout = resp && typeof resp === "object" ? resp.stdout : undefined;
    const pr = prNumberFromOutput(typeof stdout === "string" && stdout ? stdout : JSON.stringify(resp ?? ""));
    if (pr === null) return null;
    doc.pr = pr;
    writeFileSync(join(wt, JOB_DIR, "slot.json"), JSON.stringify(doc, null, 1));
    writeOutcome(wt, { status: "pr-opened", pr });
    await deps.setPr(doc, pr);
    await deps.renamePane(doc, `#${pr} ${doc.itemRef ?? ""} ${doc.title ?? ""}`);
  } else if (new RegExp(MERGE.source).test(cmd)) {
    await deps.sweep(doc); // the sweep asks the merge gate itself; nothing is written here
  }
  return null;
};

/** pr-opened, when the worker pushed a new commit to its PR branch since the prompt and left nothing behind. */
async function pushed(wt: string, doc: SlotDoc, o: Record<string, any>, deps: HookDeps): Promise<Record<string, unknown> | null> {
  if (!(o.pr && o.head && doc.branch)) return null;
  const head = (await deps.git(wt, ["rev-parse", "HEAD"]))?.trim() ?? "";
  const remote = (await deps.git(wt, ["rev-parse", `refs/remotes/origin/${doc.branch}`]))?.trim() ?? "";
  const dirty = await deps.git(wt, ["status", "--porcelain"]);
  // git moves origin/<branch> only when a push succeeds.
  if (dirty === null || dirty.trim() || !head || head !== remote || head === o.head) return null;
  return { status: "pr-opened", pr: o.pr };
}

/** done, when the signed-in account has a review on the PR's current head. */
async function reviewed(doc: SlotDoc, deps: HookDeps): Promise<Record<string, unknown> | null> {
  const pr = String(doc.jobId ?? "");
  if (!doc.reviewRepo || !/^\d+$/.test(pr)) return null;
  const view = await deps.prView(doc.reviewRepo, Number(pr));
  const me = (await deps.viewer()).toLowerCase();
  const reviews = (Array.isArray(view.reviews) ? view.reviews : []) as Array<Record<string, any>>;
  for (const r of [...reviews].reverse()) {
    if (String(r.author?.login ?? "").toLowerCase() === me && r.commit?.oid === view.headRefOid) {
      return { status: "done", detail: `review posted: ${String(r.state ?? "?").toLowerCase()}` };
    }
  }
  return null;
}

const onStop: Handler = async (_event, p, doc, wt, deps) => {
  if (p.stop_hook_active) return null; // the second attempt: let it stop, never loop
  const o = readOutcome(wt);
  if (!["", "working", undefined].includes(o.status)) return null;
  // The outcome the worker would write after a push or a verdict, read off git or GitHub instead.
  let found: Record<string, unknown> | null = null;
  try {
    found = doc.kind === "review" ? await reviewed(doc, deps) : await pushed(wt, doc, o, deps);
  } catch {
    found = null;
  }
  if (found) {
    writeOutcome(wt, found);
    return null;
  }
  return { decision: "block", reason: `Write ${JOB_DIR}/outcome.json first: one of ${OUTCOMES}.` };
};

const onPermissionRequest: Handler = async (_event, p, doc, wt, deps) => {
  const current = readOutcome(wt);
  if (!["", "working", undefined].includes(current.status)) return null; // the worker's own outcome wins
  const what = `${p.tool_name ?? "?"} ${JSON.stringify(p.tool_input ?? {}).slice(0, 200)}`;
  writeOutcome(wt, { ...prompted(current), status: "blocked", by: "hook", detail: `waiting on a permission prompt: ${what}` });
  await deps.comment(doc, `Agent ${doc.agent} is waiting on a permission prompt: ${what}`);
  return null;
};

const onPermissionDenied: Handler = async (_event, p, _doc, wt) => {
  const line = `${new Date().toISOString().slice(0, 19)} ${p.tool_name ?? "?"} ${p.reason ?? ""} ${JSON.stringify(p.tool_input ?? {}).slice(0, 200)}\n`;
  appendFileSync(join(wt, JOB_DIR, "denied.log"), line);
  return null;
};

export const HANDLERS: Record<string, Handler> = {
  SessionStart: onContext,
  PostCompact: onContext,
  PreToolUse: onPre,
  PostToolUse: onPost,
  Stop: onStop,
  PermissionRequest: onPermissionRequest,
  PermissionDenied: onPermissionDenied,
};

export async function handle(event: string, p: Payload, deps: HookDeps, env: Env): Promise<Out> {
  let found: ReturnType<typeof findSlot>;
  try {
    found = findSlot(String(p.cwd || process.cwd()));
  } catch (err) {
    if (event === "PreToolUse") return deny(event, `the slot file is unreadable, so no tool call can be checked: ${(err as Error).message}`);
    throw err;
  }
  if (!found) return null; // a person's own session in the repo: not ours
  const { doc, wt } = found;
  if (doc.stateDir && !env.HERDR_PLUGIN_STATE_DIR) env.HERDR_PLUGIN_STATE_DIR = doc.stateDir;
  if (doc.configDir && !env.HERDR_PLUGIN_CONFIG_DIR) env.HERDR_PLUGIN_CONFIG_DIR = doc.configDir;
  const handler = HANDLERS[event];
  if (!handler) return null;
  try {
    return await handler(event, p, doc, wt, deps);
  } catch (err) {
    if (event !== "PreToolUse") throw err; // cmdHook fails open
    const e = err as Error;
    return deny(event, `hook check failed: ${e.name}: ${e.message}`);
  }
}

/** `hook <event>`: JSON in on stdin, hook JSON out. Exit 0 unless the event is missing. */
export async function cmdHook(
  argv: string[],
  stdin: string,
  deps: HookDeps,
  print: (s: string) => void,
  warn: (s: string) => void,
  env: Env = process.env,
): Promise<number> {
  if (argv.length !== 1) {
    warn("usage: agent-dev hook <event>");
    return 2;
  }
  let p: unknown;
  try {
    p = JSON.parse(stdin);
  } catch {
    p = {};
  }
  if (typeof p !== "object" || p === null || Array.isArray(p)) p = {};
  try {
    const out = await handle(argv[0]!, p as Payload, deps, env);
    if (out) print(JSON.stringify(out));
  } catch (err) {
    const e = err as Error;
    warn(`hook ${argv[0]} failed: ${e.name}: ${e.message}`); // fail open, say why
  }
  return 0;
}
