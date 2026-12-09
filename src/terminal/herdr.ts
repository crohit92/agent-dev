// A thin wrapper over the herdr CLI. Rules it enforces:
//   * every id is read from herdr's answer; ids are opaque and never guessed;
//   * `pane split` and `workspace create` always pass --no-focus, since the
//     user's focus is theirs (the other commands used here have no focus option);
//   * bare `herdr` is never run: it opens the TUI;
//   * nothing here reads rendered terminal output.

import { RunError, run, type Runner } from "../util/run.ts";

export const ORCHESTRATOR_SHARE = 0.25; // the loop's own pane keeps the left quarter
// A terminal cell is about twice as tall as it is wide, so a pane looks wide when width >= height * CELL_ASPECT.
export const CELL_ASPECT = 2.0;
export const HERDR_TIMEOUT_MS = 30_000; // herdr talks to a local server, never the network
// `agent start` waits for Claude to be ready. agent-dev waits longer than herdr does,
// so herdr answers `timeout` instead of being killed just as it answers.
export const START_TIMEOUT_MS = 60_000;
const START_RETRY_MS = 10_000;
const SOURCE = "agent-dev";

export class HerdrError extends Error {
  override name = "HerdrError";
}

type Obj = Record<string, unknown>;
type Rect = { x: number; y: number; width: number; height: number };

/** The pane with the largest area, or undefined for none. */
function largest(panes: string[], rects: Map<string, Rect>): string | undefined {
  const area = (p: string) => rects.get(p)!.width * rects.get(p)!.height;
  return panes.length ? panes.reduce((a, b) => (area(b) > area(a) ? b : a)) : undefined;
}
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export interface Timing {
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
}
const realTiming: Timing = { clock: () => Date.now(), sleep: (ms) => Bun.sleep(ms) };

export class HerdrTerminal {
  constructor(
    private readonly runner: Runner = run,
    private readonly timing: Timing = realTiming,
  ) {}

  private async raw(args: string[], timeoutMs = HERDR_TIMEOUT_MS) {
    try {
      return await this.runner(["herdr", ...args], { timeoutMs });
    } catch (err) {
      if (err instanceof RunError) throw new HerdrError(err.message);
      throw err;
    }
  }

  /** herdr's plain stdout, for the few commands that print no JSON. */
  async text(args: string[]): Promise<string> {
    const res = await this.raw(args);
    if (res.code !== 0) throw new HerdrError(`herdr ${args.slice(0, 2).join(" ")} exited ${res.code}: ${res.stderr.trim()}`);
    return res.stdout;
  }

  /** herdr's `result`. `printsNothing`: empty output with exit 0 is success. */
  async call(args: string[], opts: { printsNothing?: boolean; timeoutMs?: number } = {}): Promise<Obj> {
    const res = await this.raw(args, opts.timeoutMs);
    let doc: unknown = null;
    try {
      doc = JSON.parse(res.stdout);
    } catch {
      doc = null;
    }
    // An error payload wins even over the exit code: it names what broke.
    if (isObj(doc) && isObj(doc.error)) throw new HerdrError(`herdr ${String(doc.error.code ?? "?")}: ${String(doc.error.message ?? "")}`);
    if (res.code !== 0) throw new HerdrError(`herdr ${args.slice(0, 2).join(" ")} exited ${res.code}: ${res.stderr.trim()}`);
    if (doc === null) {
      if (opts.printsNothing && !res.stdout.trim()) return {};
      throw new HerdrError(`herdr returned non-JSON: ${res.stdout.slice(0, 200)}`);
    }
    return isObj(doc) && isObj(doc.result) ? doc.result : {};
  }

  /** Every live workspace id. Never a label: labels repeat, and people rename them. */
  async workspaceIds(): Promise<Set<string>> {
    const rows = (await this.call(["workspace", "list"])).workspaces;
    return new Set((Array.isArray(rows) ? rows : []).filter(isObj).map((r) => String(r.workspace_id)));
  }

  /** Every live pane id, in every workspace: a slot's pane can sit in a workspace the repo no longer uses. */
  async paneIds(): Promise<Set<string>> {
    const rows = (await this.call(["pane", "list"])).panes;
    return new Set((Array.isArray(rows) ? rows : []).filter(isObj).map((r) => String(r.pane_id)));
  }

  async panes(workspace: string): Promise<string[]> {
    const rows = (await this.call(["pane", "list", "--workspace", workspace])).panes;
    return (Array.isArray(rows) ? rows : []).filter(isObj).map((r) => String(r.pane_id));
  }

  /** [workspace id, root pane id or null] of a new workspace. */
  async createWorkspace(label: string, cwd: string): Promise<[string, string | null]> {
    const res = await this.call(["workspace", "create", "--label", label, "--cwd", cwd, "--no-focus"]);
    const id = isObj(res.workspace) ? res.workspace.workspace_id : undefined;
    if (typeof id !== "string" || !id) throw new HerdrError(`workspace create returned no workspace_id: ${JSON.stringify(res)}`);
    const root = isObj(res.root_pane) ? res.root_pane.pane_id : undefined;
    return [id, typeof root === "string" ? root : null];
  }

  /** Splits `pane` and returns the new pane's id. `ratio` is the share the split pane keeps. */
  async splitPane(cwd: string, direction: "right" | "down", pane: string, ratio?: number): Promise<string> {
    const argv = ["pane", "split", "--direction", direction, "--cwd", cwd, "--no-focus", "--pane", pane];
    if (ratio !== undefined) argv.push("--ratio", String(ratio));
    const res = await this.call(argv);
    const id = isObj(res.pane) ? res.pane.pane_id : undefined;
    if (typeof id !== "string" || !id) throw new HerdrError(`pane split returned no pane_id: ${JSON.stringify(res)}`);
    return id;
  }

  private async rects(pane: string): Promise<Map<string, Rect>> {
    const layout = (await this.call(["pane", "layout", "--pane", pane])).layout;
    const rows = isObj(layout) && Array.isArray(layout.panes) ? layout.panes.filter(isObj) : [];
    return new Map(
      rows.map((r) => {
        const rect = isObj(r.rect) ? r.rect : {};
        return [String(r.pane_id), { x: Number(rect.x ?? 0), y: Number(rect.y ?? 0), width: Number(rect.width ?? 0), height: Number(rect.height ?? 0) }];
      }),
    );
  }

  /**
   * Makes the pane for a new worker and returns its id. With a live anchor
   * (the loop's own pane), the worker opens in the anchor's tab: the anchor
   * keeps the left quarter and is split only for the first worker there, and
   * each later worker halves the largest of the repo's worker panes in that
   * tab along its longer side. A worker pane in another tab is never split.
   * With no live anchor, the same rule runs on the tab of the repo's first
   * worker pane, or else of the workspace's top-left pane. No other pane is
   * ever split.
   */
  async placePane(workspace: string, cwd: string, workers: Set<string>, anchor?: string | null): Promise<string> {
    const live = await this.panes(workspace);
    if (!live.length) throw new HerdrError(`workspace ${workspace} has no panes to split`);
    if (anchor && live.includes(anchor)) {
      // `pane layout` answers for the anchor's own tab only.
      const rects = await this.rects(anchor);
      const target = largest(live.filter((p) => workers.has(p) && rects.has(p)), rects);
      return target ? this.halve(cwd, target, rects) : this.splitPane(cwd, "right", anchor, ORCHESTRATOR_SHARE);
    }
    const mine = live.filter((p) => workers.has(p));
    if (mine.length) {
      const rects = await this.rects(mine[0]!);
      const target = largest(mine.filter((p) => rects.has(p)), rects);
      if (target) return this.halve(cwd, target, rects);
    }
    const rects = await this.rects(live[0]!);
    const all = [...rects.entries()];
    all.sort(([, a], [, b]) => a.x - b.x || a.y - b.y);
    return this.splitPane(cwd, "right", all[0]?.[0] ?? live[0]!, ORCHESTRATOR_SHARE);
  }

  /** Halves `target` along its longer side. */
  private halve(cwd: string, target: string, rects: Map<string, Rect>): Promise<string> {
    const r = rects.get(target)!;
    return this.splitPane(cwd, r.width >= r.height * CELL_ASPECT ? "right" : "down", target, 0.5);
  }

  /**
   * Starts a Claude Code worker in an existing pane. A new pane's shell may
   * not be at its prompt yet (`agent_pane_busy`), so that is retried for a
   * few seconds. `agent_not_ready` means Claude stopped at a startup dialog,
   * which only a person can answer.
   */
  async startAgent(name: string, pane: string, args: string[]): Promise<void> {
    const argv = ["agent", "start", name, "--kind", "claude", "--pane", pane, "--timeout", String(START_TIMEOUT_MS)];
    if (args.length) argv.push("--", ...args);
    const deadline = this.timing.clock() + START_RETRY_MS;
    for (;;) {
      try {
        await this.call(argv, { timeoutMs: START_TIMEOUT_MS + 15_000 });
        return;
      } catch (err) {
        if (!(err instanceof HerdrError)) throw err;
        if (err.message.includes("agent_not_ready")) {
          throw new HerdrError(
            `${err.message} -- the agent stopped at a startup dialog (folder trust, a project MCP server); start it by hand in a new worktree of the repo to see which`,
          );
        }
        if (err.message.includes("agent_pane_busy")) {
          if (this.timing.clock() < deadline) {
            await this.timing.sleep(500);
            continue;
          }
          throw new HerdrError(
            `${err.message} -- the pane is not at an interactive shell prompt; check herdr's default_shell (a bash that execs zsh is still reported as bash and never counts as ready)`,
          );
        }
        throw err;
      }
    }
  }

  /** Renames a pane, clipped to 60 characters so it stays readable. */
  async renamePane(pane: string, label: string): Promise<void> {
    await this.call(["pane", "rename", pane, label.slice(0, 60)]);
  }

  async promptAgent(name: string, text: string): Promise<void> {
    await this.call(["agent", "prompt", name, text]);
  }

  async closePane(pane: string): Promise<void> {
    await this.call(["pane", "close", pane]);
  }

  /**
   * Waits until herdr no longer lists the pane; false if it is still there at
   * the limit. `pane close` answers before the shell has exited, and until it
   * has, Windows will not delete the folder that shell runs in.
   */
  async waitPaneGone(pane: string, timeoutMs = 10_000): Promise<boolean> {
    const deadline = this.timing.clock() + timeoutMs;
    for (;;) {
      try {
        if (!(await this.paneIds()).has(pane)) return true;
      } catch {
        return false;
      }
      if (this.timing.clock() >= deadline) return false;
      await this.timing.sleep(250);
    }
  }

  /** Status badges on a workspace. herdr caps their life at 24 hours, so they are never the slot table. */
  async reportMetadata(workspace: string, tokens: Record<string, string>): Promise<void> {
    const argv = ["workspace", "report-metadata", workspace, "--source", SOURCE];
    for (const [k, v] of Object.entries(tokens)) argv.push("--token", `${k}=${v}`);
    await this.call(argv, { printsNothing: true });
  }
}
