// Reconcile (slots whose pane is gone), decisions (what waits on a person,
// including a Copilot review that never came), and the report.

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { answer, collectDecisions } from "../src/engine/decisions.ts";
import { dispatchOne } from "../src/engine/dispatch.ts";
import { applyFixes, planFixes } from "../src/engine/reconcile.ts";
import { badges, boardRows, render } from "../src/engine/report.ts";
import type { Slot } from "../src/state/slots.ts";
import { gitMust, harness, job, type Harness } from "./helpers/engine.ts";

async function ready() {
  const h = await harness();
  h.env.state.setWorkspace("r", "w1");
  h.repo.cap = 4;
  await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
  return h;
}
async function slotWith(h: Harness, id: string, outcome: unknown, kind: "issue" | "review" = "issue"): Promise<Slot> {
  const j = kind === "review" ? job(id, { kind: "pr", origin: { kind: "github", repo: "o/r" } }) : job(id);
  const s = (await dispatchOne(h.env, h.repo, j, kind, ["w1", null]))!;
  writeFileSync(join(s.worktree, ".agent-dev", "outcome.json"), JSON.stringify(outcome));
  h.term.calls = [];
  h.board.calls = [];
  return (await h.env.state.table().findByJob("r", id, kind))!;
}

describe("reconcile", () => {
  test("a pane that is still live, a done row, or a settled outcome needs nothing", async () => {
    const h = await ready();
    await slotWith(h, "1", { status: "working" });
    const s2 = await slotWith(h, "2", { status: "needs-decision" });
    h.term.panes.delete(s2.paneId);
    expect(await planFixes(h.env, [h.repo], await h.env.state.table().load(), h.term.panes)).toEqual([]);
  });

  test("a gone review is dropped; a gone clean item is handed back; a gone item with work is marked lost", async () => {
    const h = await ready();
    const r = await slotWith(h, "77", { status: "working" }, "review");
    const clean = await slotWith(h, "1", { status: "working" });
    const dirty = await slotWith(h, "2", { status: "working" });
    writeFileSync(join(dirty.worktree, "wip.txt"), "x");
    for (const s of [r, clean, dirty]) h.term.panes.delete(s.paneId);
    const fixes = await planFixes(h.env, [h.repo], await h.env.state.table().load(), h.term.panes);
    expect(fixes.map((f) => [f.slot.jobId, f.action])).toEqual([
      ["77", "drop-review"],
      ["1", "hand-back"],
      ["2", "mark-lost"],
    ]);
    expect(await applyFixes(h.env, [h.repo], fixes)).toBe(0);
    const left = await h.env.state.table().load();
    expect(left.map((s) => [s.jobId, s.state])).toEqual([["2", "lost"]]);
    expect(h.board.named("restoreReady").map((c) => c[1])).toEqual(["1"]);
  });
});

describe("decisions", () => {
  test("board decisions and worker questions merge on the item, oldest first", async () => {
    const h = await ready();
    await slotWith(h, "1", { status: "needs-decision", question: "Which key?" });
    const q = { eligible: [], decisions: [job("1", { title: "Item 1" }), job("9", { title: "Item 9" })], toReview: [] };
    const out = await collectDecisions(h.env, [h.repo], q);
    expect(out.map((d) => [d.id, d.source, d.question])).toEqual([
      ["1", "both", "Which key?"],
      ["9", "board", ""],
    ]);
  });

  test("a PR waiting on Copilot past the project's limit is a decision; under it is not", async () => {
    const h = await ready();
    const s = await slotWith(h, "1", { status: "pr-opened" });
    await h.env.state.table().setPr(s.index, 42);
    await h.env.state.table().setGate(s.index, "waiting-copilot", 29);
    const q = { eligible: [], decisions: [], toReview: [] };
    expect(await collectDecisions(h.env, [h.repo], q)).toEqual([]);
    await h.env.state.table().setGate(s.index, "waiting-copilot", 31);
    const [d] = await collectDecisions(h.env, [h.repo], q);
    expect(d).toMatchObject({ id: "1", source: "copilot", pr: 42 });
    expect(d!.question).toContain("Copilot has not reviewed PR #42");
  });

  test("answering a worker's question comments, clears the tag, wakes the worker", async () => {
    const h = await ready();
    const s = await slotWith(h, "1", { status: "needs-decision", question: "q" });
    expect(await answer(h.env, [h.repo], "r", "1", "use key B")).toBe("prompted");
    expect(h.board.named("comment")[0]).toEqual(["comment", "1", "Decision: use key B"]);
    expect(h.board.named("untag")[0]).toEqual(["untag", "1", "needs-decision"]);
    expect(String(h.term.named("promptAgent")[0]![2])).toContain("use key B");
    expect((await h.env.state.table().findByJob("r", "1"))!.phase).toBe("active");
    expect(s).toBeTruthy();
  });

  test("answering an item with no slot puts it back in ready", async () => {
    const h = await ready();
    expect(await answer(h.env, [h.repo], "r", "9", "go ahead")).toBe("restored");
    expect(h.board.named("restoreReady")[0]![1]).toBe("9");
  });

  test("answering a Copilot wait asks Copilot to review again and touches no board", async () => {
    const h = await ready();
    const s = await slotWith(h, "1", { status: "pr-opened" });
    await h.env.state.table().setPr(s.index, 42);
    await h.env.state.table().setGate(s.index, "waiting-copilot", 45);
    expect(await answer(h.env, [h.repo], "r", "1", "retry")).toBe("copilot-requested");
    expect(h.prs.named("requestCopilot")[0]).toEqual(["requestCopilot", 42]);
    expect(h.board.calls).toEqual([]);
  });
});

describe("report", () => {
  test("each repo's line, every slot, the queue, and decisions, even when empty", async () => {
    const h = await ready();
    const s = await slotWith(h, "1", { status: "pr-opened" });
    await h.env.state.table().mark(s.index, "lost");
    const text = render(await h.env.state.table().load(), { eligible: [job("5")], decisions: [], toReview: [] }, [h.repo], new Set(), [], { r: "2026-12-07 freeze" });
    expect(text).toContain("PAUSED r since 2026-12-07 freeze");
    expect(text).toContain("r: active 1/4  total 1/8  reviews 0/1");
    expect(text).toContain("<-- LOST WORK");
    expect(text).toContain("pane gone");
    expect(text).toContain("Queued: 1");
    expect(text).toContain("To review: 0");
    expect(text).toContain("Needs your decision: none");
  });

  test("board rows carry what the dashboard draws, including the gate", async () => {
    const h = await ready();
    const s = await slotWith(h, "1", { status: "blocked", detail: "need creds" });
    await h.env.state.table().setGate(s.index, "waiting-human", 0);
    const doc = boardRows(await h.env.state.table().load(), [h.repo]);
    expect(doc.repos[0]!.line).toContain("r: active");
    expect(doc.slots[0]).toMatchObject({ key: `slot:${s.index}:1`, jobId: "1", outcome: "blocked", note: "need creds", stuck: "blocked", gate: "waiting-human" });
  });

  test("badges count active work, total slots, lost and decisions", async () => {
    const h = await ready();
    const s = await slotWith(h, "1", { status: "working" });
    await h.env.state.table().mark(s.index, "lost");
    expect(badges(await h.env.state.table().load(), h.repo, 2)).toEqual({ active: "1/4", total: "1/8", lost: "1", decisions: "2" });
  });
});
