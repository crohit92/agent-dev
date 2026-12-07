// Reaping on herdr events. Most events are not ours; a pane that exits with
// no final outcome is lost work, never a finished job.

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatchOne } from "../src/engine/dispatch.ts";
import { cmdReap, cmdRelease, reapEvent } from "../src/engine/reap.ts";
import type { Slot } from "../src/state/slots.ts";
import { gitMust, harness, job, prView, type Harness } from "./helpers/engine.ts";

async function ready() {
  const h = await harness();
  h.env.state.setWorkspace("r", "w1");
  await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
  return h;
}
async function slotWith(h: Harness, outcome: unknown, pr?: number): Promise<Slot> {
  const s = (await dispatchOne(h.env, h.repo, job("12"), "issue", ["w1", null]))!;
  if (pr) await h.env.state.table().setPr(s.index, pr);
  if (outcome !== undefined) writeFileSync(join(s.worktree, ".agent-dev", "outcome.json"), JSON.stringify(outcome));
  h.term.calls = [];
  h.board.calls = [];
  return (await h.env.state.table().findByJob("r", "12"))!;
}
const ev = (type: string, pane: string, agent_status = "") => ({ event: type, data: { type, pane_id: pane, ...(agent_status ? { agent_status } : {}) } });
const row = async (h: Harness) => (await h.env.state.table().load())[0];

describe("reapEvent", () => {
  test("no pane id, or someone else's pane, is ignored, saying so", async () => {
    const h = await ready();
    expect(await reapEvent(h.env, {}, [h.repo])).toBe("ignored");
    expect(await reapEvent(h.env, ev("pane_closed", "w5:p9"), [h.repo])).toBe("ignored");
    expect(h.env.errors.join("\n")).toContain("no pane id");
  });

  test("a status event is recorded with its time; working makes the slot active again", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "working" });
    await h.env.state.table().setPhase(s.index, "passive");
    expect(await reapEvent(h.env, ev("pane_agent_status_changed", s.paneId, "working"), [h.repo])).toBe("active");
    expect(await row(h)).toMatchObject({ agentStatus: "working", phase: "active", statusAt: "2026-12-07T12:00:00.000Z" });
  });

  test("blocked frees the seat", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "working" });
    expect(await reapEvent(h.env, ev("pane_agent_status_changed", s.paneId, "blocked"), [h.repo])).toBe("passive");
  });

  test("a pane that exits with no final outcome is lost work: held, passive, and loud", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "pr-opened", pr: 7 });
    expect(await reapEvent(h.env, ev("pane_exited", s.paneId), [h.repo])).toBe("lost");
    expect(await row(h)).toMatchObject({ state: "lost", phase: "passive", pr: 7 });
    expect(h.env.errors.join("\n")).toContain("LOST WORK");
  });

  test("a pane a sweep is closing (row done) is not lost", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "working" });
    await h.env.state.table().setPhase(s.index, "done");
    expect(await reapEvent(h.env, ev("pane_closed", s.paneId), [h.repo])).toBe("done");
  });

  test("done or failed hands the row to the sweep", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" });
    expect(await reapEvent(h.env, ev("pane_agent_status_changed", s.paneId, "idle"), [h.repo])).toBe("swept");
    expect(h.board.named("close").length).toBe(1);
  });

  test("done with no config waits for a sweep", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" });
    expect(await reapEvent(h.env, ev("pane_agent_status_changed", s.paneId, "idle"), null)).toBe("done");
    expect((await row(h))!.phase).toBe("done");
  });

  test("pr-opened goes passive and records the PR; merged sweeps only when the gate agrees", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "pr-opened", pr: 9 });
    expect(await reapEvent(h.env, ev("pane_agent_status_changed", s.paneId, "idle"), [h.repo])).toBe("passive");
    expect((await row(h))!.pr).toBe(9);
    writeFileSync(join(s.worktree, ".agent-dev", "outcome.json"), JSON.stringify({ status: "merged", pr: 9 }));
    h.prs.views.set(9, prView("waiting-human"));
    expect(await reapEvent(h.env, ev("pane_agent_status_changed", s.paneId, "idle"), [h.repo])).toBe("passive");
    h.prs.views.set(9, prView("merged"));
    expect(await reapEvent(h.env, ev("pane_agent_status_changed", s.paneId, "idle"), [h.repo])).toBe("swept");
  });
});

describe("cmdReap", () => {
  test("a freed seat starts a work run at once; a status change that frees nothing does not", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "pr-opened", pr: 9 });
    expect(await cmdReap(h.env, [h.repo], JSON.stringify(ev("pane_agent_status_changed", s.paneId, "idle")))).toBe(0);
    expect(h.env.spawned).toEqual([["work", "--repo", "r"]]);
    h.env.spawned.length = 0;
    await cmdReap(h.env, [h.repo], JSON.stringify(ev("pane_agent_status_changed", s.paneId, "idle")));
    expect(h.env.spawned).toEqual([]); // already passive
  });

  test("a paused repo's freed seat stays empty", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "pr-opened", pr: 9 });
    h.env.state.pause("r", "x");
    await cmdReap(h.env, [h.repo], JSON.stringify(ev("pane_agent_status_changed", s.paneId, "idle")));
    expect(h.env.spawned).toEqual([]);
  });

  test("bad event JSON is an ignored event, not a crash", async () => {
    const h = await ready();
    expect(await cmdReap(h.env, [h.repo], "{oops")).toBe(0);
  });
});

describe("cmdRelease", () => {
  test("drops a row by hand", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "working" });
    expect(await cmdRelease(h.env, [String(s.index)])).toBe(0);
    expect(await cmdRelease(h.env, [String(s.index)])).toBe(1);
    expect(await cmdRelease(h.env, ["x"])).toBe(2);
  });
});
