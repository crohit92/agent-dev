// The herdr wrapper. Every id is read from herdr's answer, never guessed; a
// split never takes the user's focus; bare `herdr` (the TUI) is never run.

import { describe, expect, test } from "bun:test";
import { HerdrError, HerdrTerminal, HERDR_TIMEOUT_MS, START_TIMEOUT_MS } from "../src/terminal/herdr.ts";
import { FakeRunner } from "./helpers/fake-runner.ts";

const ok = (result: unknown) => ({ stdout: JSON.stringify({ result }) });

function clockAndSleep() {
  let t = 0;
  return { clock: () => t, sleep: async (ms: number) => void (t += ms) };
}

const term = (f: FakeRunner) => new HerdrTerminal(f.runner, clockAndSleep());

describe("call", () => {
  test("returns the result object, and passes the time limit", async () => {
    const f = new FakeRunner().on("workspace list", ok({ workspaces: [{ workspace_id: "w1", label: "A" }, { workspace_id: "w2", label: "A" }] }));
    expect(await term(f).workspaceIds()).toEqual(new Set(["w1", "w2"])); // ids, even when labels repeat
    expect(f.calls[0]!.argv).toEqual(["herdr", "workspace", "list"]);
    expect(f.calls[0]!.opts.timeoutMs).toBe(HERDR_TIMEOUT_MS);
  });

  test("an error payload is a HerdrError naming its code, even with exit 0", async () => {
    const f = new FakeRunner().on("pane list", { stdout: JSON.stringify({ error: { code: "not_found", message: "no pane" } }) });
    await expect(term(f).paneIds()).rejects.toThrow("herdr not_found: no pane");
  });

  test("a non-zero exit fails even with a result body", async () => {
    const f = new FakeRunner().on("pane list", { code: 1, stdout: JSON.stringify({ result: { panes: [] } }), stderr: "boom" });
    await expect(term(f).paneIds()).rejects.toThrow("exited 1: boom");
  });

  test("non-JSON output is a HerdrError", async () => {
    await expect(term(new FakeRunner().on("pane list", { stdout: "hello" })).paneIds()).rejects.toBeInstanceOf(HerdrError);
  });

  test("herdr missing or stalled is a HerdrError", async () => {
    const t = new HerdrTerminal(async () => {
      throw new (await import("../src/util/run.ts")).RunError("herdr is not on PATH");
    });
    await expect(t.paneIds()).rejects.toThrow("herdr is not on PATH");
  });

  test("pane ids come from every workspace", async () => {
    const f = new FakeRunner().on("pane list", ok({ panes: [{ pane_id: "w1:p1" }, { pane_id: "w2:p4" }] }));
    expect(await term(f).paneIds()).toEqual(new Set(["w1:p1", "w2:p4"]));
    expect(f.calls[0]!.argv).toEqual(["herdr", "pane", "list"]);
  });
});

describe("workspace and panes", () => {
  test("create passes --no-focus and reads the root pane out of its object", async () => {
    const f = new FakeRunner().on("workspace create", ok({ workspace: { workspace_id: "w9" }, root_pane: { pane_id: "w9:p1" } }));
    expect(await term(f).createWorkspace("Fusion", "C:/r")).toEqual(["w9", "w9:p1"]);
    expect(f.calls[0]!.argv).toEqual(["herdr", "workspace", "create", "--label", "Fusion", "--cwd", "C:/r", "--no-focus"]);
  });

  test("create without a root pane says null; without an id it fails", async () => {
    expect(await term(new FakeRunner().on("workspace create", ok({ workspace: { workspace_id: "w9" } }))).createWorkspace("F", "C:/r")).toEqual(["w9", null]);
    await expect(term(new FakeRunner().on("workspace create", ok({}))).createWorkspace("F", "C:/r")).rejects.toThrow("no workspace_id");
  });

  test("split reads the new pane's id, never focuses, and passes the ratio", async () => {
    const f = new FakeRunner().on("pane split", ok({ pane: { pane_id: "w1:p7" } }));
    expect(await term(f).splitPane("C:/wt", "down", "w1:p2", 0.5)).toBe("w1:p7");
    expect(f.calls[0]!.argv).toEqual(["herdr", "pane", "split", "--direction", "down", "--cwd", "C:/wt", "--no-focus", "--pane", "w1:p2", "--ratio", "0.5"]);
    await expect(term(new FakeRunner().on("pane split", ok({}))).splitPane("C:/wt", "right", "p")).rejects.toThrow("no pane_id");
  });

  test("rename clips the label to 60 characters; close passes the pane id", async () => {
    const f = new FakeRunner().on("pane rename", ok({})).on("pane close", ok({}));
    await term(f).renamePane("w1:p1", "x".repeat(80));
    await term(f).closePane("w1:p1");
    expect(f.calls[0]!.argv).toEqual(["herdr", "pane", "rename", "w1:p1", "x".repeat(60)]);
    expect(f.calls[1]!.argv).toEqual(["herdr", "pane", "close", "w1:p1"]);
  });

  test("report-metadata prints nothing on success; one token per entry", async () => {
    const f = new FakeRunner().on("report-metadata", { stdout: "" });
    await term(f).reportMetadata("w1", { work: "2/2", review: "0/1" });
    expect(f.calls[0]!.argv).toEqual(["herdr", "workspace", "report-metadata", "w1", "--source", "agent-dev", "--token", "work=2/2", "--token", "review=0/1"]);
  });

  test("empty output is an error for a command that should answer", async () => {
    await expect(term(new FakeRunner().on("pane list", { stdout: "" })).paneIds()).rejects.toBeInstanceOf(HerdrError);
  });
});

describe("placing a worker's pane", () => {
  function layout(live: string[], rects: Record<string, [number, number, number, number]> = {}) {
    const f = new FakeRunner()
      .on("pane list --workspace", ok({ panes: live.map((p) => ({ pane_id: p })) }))
      .on("pane layout", ok({ layout: { panes: Object.entries(rects).map(([p, [x, y, width, height]]) => ({ pane_id: p, rect: { x, y, width, height } })) } }))
      .on("pane split", ok({ pane: { pane_id: "new" } }));
    return f;
  }
  const split = (f: FakeRunner) => {
    const c = f.calls.find((c) => c.argv.includes("split"))!;
    const a = c.argv;
    return [a[a.indexOf("--pane") + 1], a[a.indexOf("--direction") + 1], a[a.indexOf("--ratio") + 1]];
  };

  test("the first worker splits the orchestrator right, which keeps a quarter", async () => {
    const f = layout(["root"]);
    expect(await term(f).placePane("w1", "C:/wt", new Set(), "root")).toBe("new");
    expect(split(f)).toEqual(["root", "right", "0.25"]);
  });

  test("with no root pane, the top-left pane is the orchestrator", async () => {
    const f = layout(["b", "a"], { a: [0, 0, 143, 73], b: [143, 0, 142, 73] });
    await term(f).placePane("w1", "C:/wt", new Set());
    expect(split(f)).toEqual(["a", "right", "0.25"]);
  });

  test("a wide worker pane splits right; the largest is chosen and a tall one splits down", async () => {
    const wide = layout(["o", "w1"], { o: [0, 0, 72, 73], w1: [72, 0, 213, 73] });
    await term(wide).placePane("w", "C:/wt", new Set(["w1"]));
    expect(split(wide)).toEqual(["w1", "right", "0.5"]);
    const tall = layout(["o", "w1", "w2"], { o: [0, 0, 72, 73], w1: [72, 0, 106, 73], w2: [178, 0, 107, 73] });
    await term(tall).placePane("w", "C:/wt", new Set(["w1", "w2"]));
    expect(split(tall)).toEqual(["w2", "down", "0.5"]);
  });

  test("only the repo's own worker panes are split, and a closed one is not a candidate", async () => {
    const f = layout(["o", "mine", "w1"], { o: [0, 0, 150, 73], mine: [150, 0, 100, 73], w1: [250, 0, 35, 36] });
    await term(f).placePane("w", "C:/wt", new Set(["gone", "w1"]));
    expect(split(f)[0]).toBe("w1");
  });

  // Two tabs: `pane layout` answers with the asked pane's own tab.
  function tabs(live: string[], tab: Record<string, string>, rects: Record<string, [number, number, number, number]>) {
    const f = new FakeRunner()
      .on("pane list --workspace", ok({ panes: live.map((p) => ({ pane_id: p, tab_id: tab[p] })) }))
      .on("pane split", ok({ pane: { pane_id: "new" } }));
    f.on("pane layout", (argv: string[]) => {
      const t = tab[argv[argv.indexOf("--pane") + 1]!];
      const panes = Object.entries(rects).filter(([p]) => tab[p] === t).map(([p, [x, y, width, height]]) => ({ pane_id: p, rect: { x, y, width, height } }));
      return ok({ layout: { panes } });
    });
    return f;
  }

  test("the first worker in the anchor's tab splits the anchor, though another tab is listed first", async () => {
    const tab = { a: "t1", b: "t1", loop: "t2" };
    const f = tabs(["a", "b", "loop"], tab, { a: [0, 0, 143, 73], b: [143, 0, 142, 73], loop: [0, 0, 285, 73] });
    await term(f).placePane("w", "C:/wt", new Set(), "loop");
    expect(split(f)).toEqual(["loop", "right", "0.25"]);
  });

  test("a worker pane in another tab is never split; the anchor's tab gets the worker", async () => {
    const tab = { old: "t1", loop: "t2", w2: "t2" };
    const rects: Record<string, [number, number, number, number]> = { old: [0, 0, 285, 73], loop: [0, 0, 72, 73], w2: [72, 0, 213, 73] };
    const f = tabs(["old", "loop", "w2"], tab, rects);
    await term(f).placePane("w", "C:/wt", new Set(["old", "w2"]), "loop");
    expect(split(f)).toEqual(["w2", "right", "0.5"]);
    const none = tabs(["old", "loop"], tab, rects);
    await term(none).placePane("w", "C:/wt", new Set(["old"]), "loop");
    expect(split(none)).toEqual(["loop", "right", "0.25"]);
  });

  test("a closed anchor falls back to the repo's worker panes", async () => {
    const f = layout(["o", "w1"], { o: [0, 0, 72, 73], w1: [72, 0, 213, 73] });
    await term(f).placePane("w", "C:/wt", new Set(["w1"]), "gone");
    expect(split(f)).toEqual(["w1", "right", "0.5"]);
  });

  test("a workspace with no panes fails", async () => {
    await expect(term(layout([])).placePane("w", "C:/wt", new Set())).rejects.toThrow("has no panes");
  });
});

describe("agents", () => {
  test("start carries the name, kind, pane, herdr's own time limit and the args", async () => {
    const f = new FakeRunner().on("agent start", ok({}));
    await term(f).startAgent("r-issue-1", "w1:p2", ["--model", "opus"]);
    expect(f.calls[0]!.argv).toEqual(["herdr", "agent", "start", "r-issue-1", "--kind", "claude", "--pane", "w1:p2", "--timeout", String(START_TIMEOUT_MS), "--", "--model", "opus"]);
    // herdr times a slow start out before agent-dev kills herdr.
    expect(f.calls[0]!.opts.timeoutMs!).toBeGreaterThan(START_TIMEOUT_MS);
  });

  test("no args, no separator", async () => {
    const f = new FakeRunner().on("agent start", ok({}));
    await term(f).startAgent("a", "p", []);
    expect(f.calls[0]!.argv).not.toContain("--");
  });

  test("a pane not yet at its prompt is retried until it is", async () => {
    let n = 0;
    const f = new FakeRunner().on("agent start", () => (n++ < 3 ? { stdout: JSON.stringify({ error: { code: "agent_pane_busy", message: "busy" } }) } : ok({})));
    await term(f).startAgent("a", "p", []);
    expect(n).toBe(4);
  });

  test("busy past the deadline fails with the default_shell hint", async () => {
    const f = new FakeRunner().on("agent start", { stdout: JSON.stringify({ error: { code: "agent_pane_busy", message: "busy" } }) });
    await expect(term(f).startAgent("a", "p", [])).rejects.toThrow("default_shell");
  });

  test("a startup dialog fails at once, saying what to check", async () => {
    const f = new FakeRunner().on("agent start", { stdout: JSON.stringify({ error: { code: "agent_not_ready", message: "dialog" } }) });
    await expect(term(f).startAgent("a", "p", [])).rejects.toThrow("startup dialog");
    expect(f.calls.length).toBe(1);
  });

  test("any other error fails at once", async () => {
    const f = new FakeRunner().on("agent start", { stdout: JSON.stringify({ error: { code: "timeout", message: "slow" } }) });
    await expect(term(f).startAgent("a", "p", [])).rejects.toThrow("herdr timeout: slow");
    expect(f.calls.length).toBe(1);
  });

  test("prompt passes name and text as separate arguments", async () => {
    const f = new FakeRunner().on("agent prompt", ok({}));
    await term(f).promptAgent("r-issue-1", "fix thread T1; then stop");
    expect(f.calls[0]!.argv).toEqual(["herdr", "agent", "prompt", "r-issue-1", "fix thread T1; then stop"]);
  });
});

describe("waitPaneGone", () => {
  test("returns true once herdr stops listing the pane", async () => {
    let n = 0;
    const f = new FakeRunner().on("pane list", () => ok({ panes: n++ < 2 ? [{ pane_id: "p" }] : [] }));
    expect(await term(f).waitPaneGone("p")).toBe(true);
  });

  test("gives up at the time limit", async () => {
    const f = new FakeRunner().on("pane list", ok({ panes: [{ pane_id: "p" }] }));
    expect(await term(f).waitPaneGone("p", 1000)).toBe(false);
  });

  test("a failed listing ends the wait", async () => {
    expect(await term(new FakeRunner().on("pane list", { code: 1, stderr: "x" })).waitPaneGone("p")).toBe(false);
  });
});

describe("text", () => {
  test("returns stdout as is; a non-zero exit fails", async () => {
    expect(await term(new FakeRunner().on("config-dir", { stdout: "C:/cfg\n" })).text(["plugin", "config-dir", "agent-dev"])).toBe("C:/cfg\n");
    await expect(term(new FakeRunner().on("config-dir", { code: 2, stderr: "no" })).text(["plugin", "config-dir", "x"])).rejects.toBeInstanceOf(HerdrError);
  });
});
