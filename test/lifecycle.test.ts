// From claim to swept: the next action for each slot, the sweep, the merge,
// the drive loop that prompts workers, and the `work` run that ties it up.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatchOne } from "../src/engine/dispatch.ts";
import {
  autoMerge,
  checkStalls,
  cmdPause,
  cmdResume,
  cmdSeats,
  cmdStart,
  derive,
  drivePrompt,
  promptKey,
  runWork,
  STALL_MINUTES,
  sweep,
  sweepSlot,
  updateBase,
} from "../src/engine/lifecycle.ts";
import { classify, type MergeCheck } from "../src/prs/merge-gate.ts";
import type { Slot } from "../src/state/slots.ts";
import { gitMust, harness, job, prView, type Harness } from "./helpers/engine.ts";

const EMPTY_Q = { eligible: [], decisions: [], toReview: [] };
const gate = (state: Parameters<typeof prView>[0], over: Record<string, unknown> = {}, threads: MergeCheck["threads"] = []) =>
  classify(prView(state, over) as never, threads, { now: Date.parse("2026-12-07T12:00:00Z") });

async function ready(opts = {}) {
  const h = await harness(opts);
  h.env.state.setWorkspace("r", "w1");
  await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
  return h;
}

/** A dispatched issue slot with `outcome`, and optionally a PR. */
async function slotWith(h: Harness, outcome: unknown, pr?: number, id = "12"): Promise<Slot> {
  const s = (await dispatchOne(h.env, h.repo, job(id), "issue", ["w1", null]))!;
  if (pr) await h.env.state.table().setPr(s.index, pr);
  writeFileSync(join(s.worktree, ".agent-dev", "outcome.json"), JSON.stringify(outcome));
  h.term.calls = [];
  h.board.calls = [];
  return (await h.env.state.table().findByJob("r", id))!;
}

const rows = (h: Harness) => h.env.state.table().load();

describe("derive", () => {
  const issue = { kind: "issue" } as Slot;
  const cases: Array<[string, Parameters<typeof prView>[0] | null, ReturnType<typeof derive>]> = [
    ["done", null, "sweep"],
    ["failed", "threads-open", "sweep"],
    ["working", null, "none"],
    ["pr-opened", "merged", "sweep"],
    ["pr-opened", "closed", "sweep"],
    ["needs-decision", "checks-failed", "hold"],
    ["blocked", "mergeable", "hold"],
    ["pr-opened", "mergeable", "merge"],
    ["merged", "mergeable", "merge"],
    ["working", "mergeable", "none"],
    ["pr-opened", "checks-failed", "prompt-fix"],
    ["pr-opened", "conflict", "prompt-fix"],
    ["pr-opened", "changes-requested", "prompt-fix"],
    ["pr-opened", "waiting-copilot", "hold"],
    ["pr-opened", "waiting-human", "hold"],
    ["pr-opened", "waiting-checks", "hold"],
    ["pr-opened", "rule-blocked", "hold"],
  ];
  for (const [st, g, want] of cases) {
    test(`${st} + ${g ?? "no PR"} -> ${want}`, () => {
      expect(derive(issue, { status: st }, g ? gate(g) : null)).toBe(want);
    });
  }

  test("open threads are a fix, and a review slot only sweeps on a final outcome", () => {
    expect(derive(issue, { status: "pr-opened" }, gate("threads-open", {}, [{ id: "T", path: "a", line: 1, author: "x", body: "y" }]))).toBe("prompt-fix");
    expect(derive({ kind: "review" } as Slot, { status: "working" }, gate("checks-failed"))).toBe("none");
    expect(derive({ kind: "review" } as Slot, { status: "done" }, null)).toBe("sweep");
  });
});

describe("prompts", () => {
  test("a drive prompt names the PR, the state and the reason", () => {
    const text = drivePrompt({ pr: 42 } as Slot, gate("checks-failed"));
    expect(text).toContain("#42");
    expect(text).toContain("checks-failed");
    expect(text).toContain("failing checks: build");
  });

  test("open threads are listed with their ids, and quoted review text is framed as data", () => {
    const t = [{ id: "PRRT_1", path: "src/a.ts", line: 3, author: "copilot-pull-request-reviewer", body: "null check" }];
    const text = drivePrompt({ pr: 42 } as Slot, gate("threads-open", {}, t));
    expect(text).toContain("- [PRRT_1] src/a.ts:3 (copilot-pull-request-reviewer): null check");
    expect(text).toContain("resolve the thread");
    expect(text).toContain("from other people");
    expect(drivePrompt({ pr: 42 } as Slot, gate("checks-failed"))).not.toContain("from other people");
  });

  test("a change request lists its threads too, so the worker knows each finding", () => {
    const t = [{ id: "PRRT_9", path: "src/b.ts", line: 7, author: "me-user", body: "handle the empty list" }];
    const text = drivePrompt({ pr: 42 } as Slot, gate("changes-requested", {}, t));
    expect(text).toContain("- [PRRT_9] src/b.ts:7 (me-user): handle the empty list");
    expect(text).toContain("resolve the thread");
    expect(drivePrompt({ pr: 42 } as Slot, gate("changes-requested"))).not.toContain("Unresolved review threads");
  });

  test("the prompt key changes on a new head only where a push is news", () => {
    const a = gate("checks-failed");
    const b = gate("checks-failed", { headRefOid: "h2" });
    expect(promptKey(a)).not.toBe(promptKey(b));
    const t = [{ id: "T1", path: "a", line: 1, author: "x", body: "y" }];
    expect(promptKey(gate("threads-open", {}, t))).not.toBe(promptKey(gate("threads-open", {}, [...t, { ...t[0]!, id: "T2" }])));
    expect(promptKey(gate("changes-requested"))).toBe(promptKey(gate("changes-requested", { headRefOid: "h2" })));
  });

  test("a new change-request review is a new round, though its body is the same", () => {
    const body = "<!-- agent-dev:review -->\nVerdict: changes requested";
    const round = (id: string, at: string, over: Record<string, unknown> = {}) =>
      gate("changes-requested", { latestReviews: [{ id, author: { login: "rohit-bluebird" }, state: "CHANGES_REQUESTED", body, submittedAt: at }], ...over });
    const first = round("PRR_1", "2026-12-09T17:36:46Z");
    const second = round("PRR_2", "2026-12-09T17:44:52Z");
    expect(first.detail).toBe(second.detail); // the text alone cannot tell the rounds apart
    expect(promptKey(first)).not.toBe(promptKey(second));
    // The worker's push or resolved threads, under the same review, are not news.
    expect(promptKey(first)).toBe(promptKey(round("PRR_1", "2026-12-09T17:36:46Z", { headRefOid: "h2" })));
    // A review with no id is told apart by its reviewer and time.
    expect(round("", "2026-12-09T17:36:46Z").requests).toEqual(["rohit-bluebird@2026-12-09T17:36:46Z"]);
  });
});

describe("sweepSlot", () => {
  test("close: the item closes, the pane closes and is waited on, the tree and branch go, the row is freed", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" }, 5);
    h.prs.views.set(5, prView("merged", { changedFiles: 2 }));
    h.prs.filesOf.set(5, [
      { path: "src/a.ts", additions: 40 },
      { path: "src/a.test.ts", additions: 9 },
    ]);
    expect(await sweepSlot(h.env, h.repo, s, "close")).toBe(true);
    // fusion's project file counts *.test.ts as test lines.
    expect(h.board.named("close")[0]).toEqual(["close", "12", { pr: 5, merged: true, devLines: 40, testLines: 9 }]);
    expect(h.term.named("closePane")[0]![1]).toBe(s.paneId);
    expect(h.term.named("waitPaneGone").length).toBe(1);
    expect(existsSync(s.worktree)).toBe(false);
    expect((await gitMust(h.repo.path, ["branch", "--list", s.branch])).trim()).toBe("");
    expect(await rows(h)).toEqual([]);
  });

  test("a close takes the outcome's PR when the slot has none", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done", pr: "9" });
    h.prs.views.set(9, prView("closed"));
    await sweepSlot(h.env, h.repo, s, "close");
    expect(h.board.named("close")[0]).toEqual(["close", "12", { pr: 9, merged: false, devLines: 0, testLines: 0 }]);
  });

  test("an item done with no PR closes with no PR read", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" });
    await sweepSlot(h.env, h.repo, s, "close");
    expect(h.board.named("close")[0]).toEqual(["close", "12", { pr: null, merged: false, devLines: 0, testLines: 0 }]);
    expect(h.prs.named("view")).toEqual([]);
  });

  test("a PR that cannot be read keeps the row for the next sweep, and closes nothing", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" }, 5);
    expect(await sweepSlot(h.env, h.repo, s, "close")).toBe(false); // no view for PR 5: the read fails
    expect(h.board.named("close")).toEqual([]);
    expect((await rows(h))[0]!.phase).toBe("done");
  });

  test("failed: tags for a decision, puts the item back in ready, and comments the reason", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "failed", detail: "the API is down" });
    await sweepSlot(h.env, h.repo, s, "failed");
    expect(h.board.named("tag")[0]).toEqual(["tag", "12", "needs-decision"]);
    expect(h.board.named("restoreReady").length).toBe(1);
    expect(String(h.board.named("comment")[0]![2])).toContain("the API is down");
  });

  test("failed with no decision tag: comments and leaves the item claimed", async () => {
    const h = await ready();
    h.repo.decision_tag = "";
    const s = await slotWith(h, { status: "failed" });
    await sweepSlot(h.env, h.repo, s, "failed");
    expect(h.board.named("tag")).toEqual([]);
    expect(h.board.named("restoreReady")).toEqual([]);
    expect(String(h.board.named("comment")[0]![2])).toContain("no reason given");
  });

  test("a board step that fails keeps the row, marked done, for the next run", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" });
    h.board.fail.close = new Error("ADO down");
    expect(await sweepSlot(h.env, h.repo, s, "close")).toBe(false);
    expect((await rows(h))[0]!.phase).toBe("done");
    expect(h.env.errors.join("\n")).toContain("ADO down");
    delete h.board.fail.close;
    expect(await sweepSlot(h.env, h.repo, (await rows(h))[0]!, "close")).toBe(true);
  });

  test("the sweep is idempotent: a tree and branch already gone are skipped", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" });
    await gitMust(h.repo.path, ["worktree", "remove", "--force", s.worktree]);
    await gitMust(h.repo.path, ["branch", "-D", s.branch]);
    expect(await sweepSlot(h.env, h.repo, s, "close")).toBe(true);
    expect(await rows(h)).toEqual([]);
  });

  test("an empty folder git has forgotten is deleted; one with files, or one git still lists, is kept", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "done" });
    await gitMust(h.repo.path, ["worktree", "remove", "--force", s.worktree]);
    mkdirSync(s.worktree); // what Windows leaves when a shell still held it
    expect(await sweepSlot(h.env, h.repo, s, "none")).toBe(true);
    expect(existsSync(s.worktree)).toBe(false);

    const s2 = await slotWith(h, { status: "done" }, undefined, "13");
    await gitMust(h.repo.path, ["worktree", "remove", "--force", s2.worktree]);
    mkdirSync(s2.worktree);
    writeFileSync(join(s2.worktree, "keep.txt"), "mine");
    expect(await sweepSlot(h.env, h.repo, s2, "none")).toBe(false);
    expect(existsSync(join(s2.worktree, "keep.txt"))).toBe(true);
  });

  test("a review slot touches no board and removes its tree", async () => {
    const h = await ready();
    const s = (await dispatchOne(h.env, h.repo, job("77", { kind: "pr", origin: { kind: "github", repo: "o/r" } }), "review", ["w1", null]))!;
    h.board.calls = [];
    expect(await sweepSlot(h.env, h.repo, s, "close")).toBe(true);
    expect(h.board.calls).toEqual([]);
    expect(existsSync(s.worktree)).toBe(false);
  });
});

describe("sweep", () => {
  test("final outcomes are swept; a merged or closed PR closes its item; open ones wait", async () => {
    const h = await ready();
    h.repo.cap = 3;
    await slotWith(h, { status: "done" }, undefined, "1");
    await slotWith(h, { status: "pr-opened" }, 21, "2");
    await slotWith(h, { status: "pr-opened" }, 22, "3");
    h.prs.views.set(21, prView("merged"));
    h.prs.views.set(22, prView("waiting-human"));
    expect(await sweep(h.env, [h.repo])).toEqual([2, 0]);
    expect((await rows(h)).map((s) => s.jobId)).toEqual(["3"]);
  });

  test("a merged outcome without a merged PR is kept", async () => {
    const h = await ready();
    await slotWith(h, { status: "merged" }, 21);
    h.prs.views.set(21, prView("waiting-copilot"));
    expect(await sweep(h.env, [h.repo])).toEqual([0, 0]);
  });

  test("a non-numeric outcome PR is no PR, and the sweep goes on", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened", pr: "abc" });
    expect(await sweep(h.env, [h.repo])).toEqual([0, 0]);
    expect(h.env.errors.join("\n")).toContain("not a PR number");
  });

  test("a lost row with nothing to save is handed back; one waiting on a person is not; --force hands back all", async () => {
    const h = await ready();
    const a = await slotWith(h, { status: "working" }, undefined, "1");
    const b = await slotWith(h, { status: "needs-decision" }, undefined, "2");
    await h.env.state.table().mark(a.index, "lost");
    await h.env.state.table().mark(b.index, "lost");
    expect(await sweep(h.env, [h.repo])).toEqual([1, 0]);
    expect(h.board.named("restoreReady").map((c) => c[1])).toEqual(["1"]);
    expect(await sweep(h.env, [h.repo], { force: true })).toEqual([1, 0]);
    expect(await rows(h)).toEqual([]);
  });

  test("a lost row with work in its tree is kept", async () => {
    const h = await ready();
    const a = await slotWith(h, { status: "working" });
    await h.env.state.table().mark(a.index, "lost");
    writeFileSync(join(a.worktree, "wip.txt"), "unsaved");
    expect(await sweep(h.env, [h.repo])).toEqual([0, 0]);
  });

  test("a done row whose tree went is swept again (Windows half-swept); an issue tree with files is left", async () => {
    const h = await ready();
    const a = await slotWith(h, { status: "done" }, undefined, "1");
    await h.env.state.table().setPhase(a.index, "done");
    await gitMust(h.repo.path, ["worktree", "remove", "--force", a.worktree]);
    expect(await sweep(h.env, [h.repo])).toEqual([1, 0]);
    expect(h.board.named("close")).toEqual([]); // the board step ran before the tree went
  });

  test("a failed merge check is counted and the sweep goes on", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened" }, 21);
    expect(await sweep(h.env, [h.repo])).toEqual([0, 1]);
  });
});

describe("autoMerge", () => {
  test("my own mergeable PR merges, pinned to the head the gate read, with the project's flags", async () => {
    const h = await ready();
    h.prs.open = [{ number: 5, author: { login: "me-user" }, headRefOid: "h1", reviews: [] }];
    h.prs.views.set(5, prView("mergeable"));
    const [merged, failed] = await autoMerge(h.env, [h.repo]);
    expect([...merged, failed]).toEqual(["r#5", 0]);
    expect(h.prs.named("merge")[0]).toEqual(["merge", 5, ["--merge", "--match-head-commit", "h1"]]);
  });

  test("only mergeable merges: waiting on Copilot or a person stays quiet", async () => {
    const h = await ready();
    h.prs.open = [
      { number: 5, author: { login: "me-user" }, headRefOid: "h1" },
      { number: 6, author: { login: "me-user" }, headRefOid: "h1" },
    ];
    h.prs.views.set(5, prView("waiting-copilot"));
    h.prs.views.set(6, prView("waiting-human"));
    const [merged, failed] = await autoMerge(h.env, [h.repo]);
    expect([merged.size, failed]).toEqual([0, 0]);
    expect(h.prs.named("merge")).toEqual([]);
  });

  test("never merges while any review thread is open, whoever opened it, even when everything else passes", async () => {
    const h = await ready();
    h.prs.open = [{ number: 5, author: { login: "me-user" }, headRefOid: "h1" }];
    h.prs.views.set(5, prView("mergeable"));
    for (const author of ["copilot-pull-request-reviewer", "kamal", "me-user"]) {
      h.prs.threadsOf.set(5, [{ id: "T1", path: "a.ts", line: 1, author, body: "x", resolved: false }]);
      const [merged] = await autoMerge(h.env, [h.repo]);
      expect(merged.size).toBe(0);
    }
    h.prs.threadsOf.set(5, [{ id: "T1", path: "a.ts", line: 1, author: "kamal", body: "x", resolved: true }]);
    expect((await autoMerge(h.env, [h.repo]))[0].size).toBe(1);
    expect(h.prs.named("merge").length).toBe(1);
  });

  test("a person's PR never merges, even with a listed login; a listed bot needs my review on the head", async () => {
    const h = await ready();
    h.repo.auto_merge_authors = ["Alice", "app/dependabot"];
    h.prs.open = [
      { number: 5, author: { login: "alice", is_bot: false }, headRefOid: "h1" },
      { number: 6, author: { login: "app/dependabot", is_bot: true }, headRefOid: "h1", reviews: [] },
      { number: 7, author: { login: "app/dependabot", is_bot: true }, headRefOid: "h1", reviews: [{ author: { login: "me-user" }, commit: { oid: "h1" } }] },
      { number: 8, author: { login: "app/other", is_bot: true }, headRefOid: "h1" },
    ];
    for (const n of [5, 6, 7, 8]) h.prs.views.set(n, prView("mergeable"));
    const [merged] = await autoMerge(h.env, [h.repo]);
    expect([...merged]).toEqual(["r#7"]);
  });

  test("drafts and PRs a slot holds are skipped", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened" }, 9);
    h.prs.open = [
      { number: 5, author: { login: "me-user" }, isDraft: true, headRefOid: "h1" },
      { number: 9, author: { login: "me-user" }, headRefOid: "h1" },
    ];
    await autoMerge(h.env, [h.repo]);
    expect(h.prs.named("view")).toEqual([]);
  });

  test("a failed list, viewer or merge is one line, counted, and the rest go on", async () => {
    const h = await ready();
    h.prs.fail.openPrs = new Error("gh down");
    expect((await autoMerge(h.env, [h.repo]))[1]).toBe(1);
    delete h.prs.fail.openPrs;
    h.prs.open = [{ number: 5, author: { login: "me-user" }, headRefOid: "h1" }, { number: 6, author: { login: "me-user" }, headRefOid: "h1" }];
    h.prs.views.set(5, prView("mergeable"));
    h.prs.views.set(6, prView("mergeable"));
    h.prs.fail.merge = new Error("head moved");
    const [merged, failed] = await autoMerge(h.env, [h.repo]);
    expect([merged.size, failed]).toEqual([0, 2]);
  });

  test("a repo with no review source is not listed", async () => {
    const h = await ready();
    delete h.repo.review;
    expect(await autoMerge(h.env, [h.repo])).toEqual([new Set(), 0]);
    expect(h.prs.calls).toEqual([]);
  });
});

describe("stalls", () => {
  async function idle(h: Harness, minutesAgo: number, outcome: unknown = { status: "working" }) {
    const s = await slotWith(h, outcome);
    await h.env.state.table().setAgentStatus(s.index, "idle", new Date(Date.parse("2026-12-07T12:00:00Z") - minutesAgo * 60_000).toISOString());
    return s;
  }

  test("idle with no outcome past the window is nudged once; still idle a window later goes passive", async () => {
    const h = await ready();
    const s = await idle(h, STALL_MINUTES + 1);
    expect(await checkStalls(h.env, new Set(["r"]))).toEqual([1, 0]);
    expect(String(h.term.named("promptAgent")[0]![2])).toContain(".agent-dev/outcome.json");
    expect(await checkStalls(h.env, new Set(["r"]))).toEqual([0, 0]); // a window has not passed since the nudge
    const later = { ...h.env, now: () => new Date(Date.parse("2026-12-07T12:00:00Z") + (STALL_MINUTES + 1) * 60_000) };
    expect(await checkStalls(later, new Set(["r"]))).toEqual([0, 1]);
    expect((await h.env.state.table().findByJob("r", s.jobId))!.phase).toBe("passive");
  });

  test("recent idle, a written outcome, or another repo's slot is left alone", async () => {
    const h = await ready();
    await idle(h, 2);
    expect(await checkStalls(h.env, new Set(["r"]))).toEqual([0, 0]);
    expect(await checkStalls(h.env, new Set(["other"]))).toEqual([0, 0]);
    const h2 = await ready();
    await idle(h2, 60, { status: "blocked" });
    expect(await checkStalls(h2.env, new Set(["r"]))).toEqual([0, 0]);
  });
});

describe("runWork", () => {
  test("a mergeable PR whose worker stopped is merged, pinned, then swept", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened" }, 5);
    h.prs.views.set(5, prView("mergeable"));
    const c = await runWork(h.env, [h.repo], EMPTY_Q);
    expect(c).toMatchObject({ merged: 1, swept: 1, failed: 0 });
    expect(h.prs.named("merge")[0]![2]).toEqual(["--merge", "--match-head-commit", "h1"]);
    expect(h.board.named("close").length).toBe(1);
  });

  test("a mergeable PR waits while its worker is mid-turn", async () => {
    const h = await ready();
    await slotWith(h, { status: "working" }, 5);
    h.prs.views.set(5, prView("mergeable"));
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).merged).toBe(0);
  });

  test("a fix is prompted once per state; the outcome goes back to working with the head", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "pr-opened" }, 5);
    h.prs.views.set(5, prView("checks-failed"));
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(1);
    expect(JSON.parse(readFileSync(join(s.worktree, ".agent-dev", "outcome.json"), "utf8"))).toEqual({ status: "working", pr: 5, head: "h1" });
    expect((await rows(h))[0]!.phase).toBe("active");
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(0);
    h.prs.views.set(5, prView("checks-failed", { headRefOid: "h2" }));
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(1);
  });

  test("each change-request round reaches the worker, though the reviewer's body never changes", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened" }, 5);
    const body = "<!-- agent-dev:review -->\nVerdict: changes requested";
    const round = (id: string, at: string, head: string) =>
      prView("changes-requested", { headRefOid: head, latestReviews: [{ id, author: { login: "reviewer" }, state: "CHANGES_REQUESTED", body, submittedAt: at }] });
    h.prs.views.set(5, round("PRR_1", "2026-12-07T10:00:00Z", "h1"));
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(1);
    // The worker pushed and resolved its threads; the change request stands until the next review.
    h.prs.views.set(5, round("PRR_1", "2026-12-07T10:00:00Z", "h2"));
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(0);
    h.prs.views.set(5, round("PRR_2", "2026-12-07T11:00:00Z", "h2"));
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(1);
    expect(h.term.named("promptAgent").length).toBe(2);
  });

  test("waiting on Copilot, a person or checks: passive, no worker turn, and the gate is recorded", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened" }, 5);
    h.prs.views.set(5, prView("waiting-copilot"));
    const c = await runWork(h.env, [h.repo], EMPTY_Q);
    expect([c.prompted, c.merged]).toEqual([0, 0]);
    const row = (await rows(h))[0]!;
    expect(row).toMatchObject({ phase: "passive", gateState: "waiting-copilot", gateMinutes: 180 });
  });

  test("a new comment while waiting is forwarded once; mine are not; none while a person owns the slot", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened" }, 5);
    const note = (author: string, at: string) => ({ id: `C-${at}`, author: { login: author }, createdAt: at, body: `hello from ${author}` });
    h.prs.views.set(5, prView("waiting-human", { comments: [note("ana", "2026-12-07T11:00:00Z"), note("me-user", "2026-12-07T11:01:00Z")] }));
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(1);
    const text = String(h.term.named("promptAgent")[0]![2]);
    expect(text).toContain("hello from ana");
    expect(text).not.toContain("hello from me-user");
    expect((await runWork(h.env, [h.repo], EMPTY_Q)).prompted).toBe(0);
  });

  test("merged PRs are swept by the drive loop; a check failure is counted and the rest go on", async () => {
    const h = await ready();
    await slotWith(h, { status: "pr-opened" }, 5, "1");
    await slotWith(h, { status: "pr-opened" }, 6, "2");
    h.prs.views.set(5, prView("merged"));
    const c = await runWork(h.env, [h.repo], EMPTY_Q);
    expect([c.swept, c.failed]).toEqual([1, 1]);
  });

  test("a lost slot is never prompted; with nothing to save it hands back its open PR", async () => {
    const h = await ready();
    const s = await slotWith(h, { status: "pr-opened" }, 5);
    await h.env.state.table().mark(s.index, "lost");
    h.prs.views.set(5, prView("checks-failed"));
    const c = await runWork(h.env, [h.repo], EMPTY_Q);
    expect(c.prompted).toBe(0);
    expect(h.board.named("restoreReady").length).toBe(1);
  });

  test("reviews start before items; auto-merge runs before reviews; origin is fetched once per repo", async () => {
    const h = await ready();
    const order: string[] = [];
    const q = { eligible: [job("1")], decisions: [], toReview: [job("77", { kind: "pr", author: "alice", origin: { kind: "github", repo: "o/r" } })] };
    h.prs.open = [];
    const origOpen = h.prs.openPrs.bind(h.prs);
    h.prs.openPrs = async () => (order.push("auto-merge"), origOpen());
    const origPlace = h.term.placePane.bind(h.term);
    h.term.placePane = async (w, cwd, ws, r) => (order.push(String(cwd).includes("review") ? "review" : "issue"), origPlace(w, cwd, ws, r));
    const c = await runWork(h.env, [h.repo], q);
    expect(c.dispatched).toBe(2);
    expect(order).toEqual(["auto-merge", "review", "issue"]);
  });

  test("a failed dispatch pauses the repo and starts nothing after it", async () => {
    const h = await ready();
    h.term.fail.startAgent = new Error("agent_not_ready");
    const c = await runWork(h.env, [h.repo], { eligible: [job("1"), job("2")], decisions: [], toReview: [] });
    expect([c.dispatched, c.failed]).toEqual([0, 1]);
    expect(h.env.state.paused("r")).toContain("could not dispatch issue 1 in r: Error: agent_not_ready");
    expect(h.board.named("claim").length).toBe(1);
  });

  test("a skipped job (lost claim) does not pause", async () => {
    const h = await ready();
    h.board.fail.claim = new (await import("../src/boards/types.ts")).ClaimLost("taken");
    await runWork(h.env, [h.repo], { eligible: [job("1")], decisions: [], toReview: [] });
    expect(h.env.state.paused("r")).toBeNull();
  });

  test("the workspace is looked up once, and only when there is a job", async () => {
    const h = await ready();
    await runWork(h.env, [h.repo], EMPTY_Q);
    expect(h.term.named("workspaceIds")).toEqual([]);
    h.repo.cap = 3;
    await runWork(h.env, [h.repo], { eligible: [job("1"), job("2")], decisions: [], toReview: [] });
    expect(h.term.named("workspaceIds").length).toBe(1);
  });

  test("overrides reach dispatch: cap 0 claims nothing and touches no board", async () => {
    const h = await ready();
    h.repo.cap = 0;
    expect((await runWork(h.env, [h.repo], { eligible: [job("1")], decisions: [], toReview: [] })).dispatched).toBe(0);
    expect(h.board.calls).toEqual([]);
  });
});

describe("updateBase", () => {
  async function behind() {
    const h = await harness();
    const other = join(h.tmp, "other");
    await gitMust(h.tmp, ["clone", "-q", h.origin, other]);
    writeFileSync(join(other, "new.txt"), "x");
    await gitMust(other, ["add", "new.txt"]);
    await gitMust(other, ["commit", "-q", "-m", "new"]);
    await gitMust(other, ["push", "-q", "origin", "main"]);
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    return h;
  }

  test("on the base branch it fast-forwards", async () => {
    const h = await behind();
    await updateBase(h.env, h.repo);
    expect(existsSync(join(h.repo.path, "new.txt"))).toBe(true);
  });

  test("a local commit leaves it as is, and says so on stdout", async () => {
    const h = await behind();
    writeFileSync(join(h.repo.path, "mine.txt"), "x");
    await gitMust(h.repo.path, ["add", "mine.txt"]);
    await gitMust(h.repo.path, ["commit", "-q", "-m", "mine"]);
    await updateBase(h.env, h.repo);
    expect(existsSync(join(h.repo.path, "new.txt"))).toBe(false);
    expect(h.env.lines.join("\n")).toContain("not fast-forwarded");
  });

  test("on another branch, only the base branch moves", async () => {
    const h = await behind();
    await gitMust(h.repo.path, ["checkout", "-q", "-b", "feature"]);
    await updateBase(h.env, h.repo);
    expect(existsSync(join(h.repo.path, "new.txt"))).toBe(false);
    expect((await gitMust(h.repo.path, ["rev-parse", "main"])).trim()).toBe((await gitMust(h.repo.path, ["rev-parse", "origin/main"])).trim());
  });
});

describe("commands", () => {
  const out = (h: Harness) => h.env.lines.join("\n");

  test("pause and resume one repo", async () => {
    const h = await harness();
    expect(await cmdPause(h.env, [h.repo], ["release", "freeze"])).toBe(0);
    expect(h.env.state.paused("r")).toContain("release freeze");
    expect(await cmdResume(h.env, [h.repo], [])).toBe(0);
    expect(await cmdResume(h.env, [h.repo], [])).toBe(1);
    expect(await cmdResume(h.env, [h.repo, { ...h.repo, id: "s" }], [])).toBe(2);
  });

  test("seats: show, set, start filling at once on a raise, and reset", async () => {
    const h = await harness();
    expect(await cmdSeats(h.env, [h.repo], [])).toBe(0);
    expect(out(h)).toContain("r: work 2 (user.toml), review 1 (user.toml)");
    expect(await cmdSeats(h.env, [h.repo], ["work", "3", "review", "0"])).toBe(0);
    expect(h.env.state.seats("r")).toEqual({ cap: 3, review_cap: 0 });
    expect(h.env.spawned).toEqual([["work", "--repo", "r"]]);
    expect(await cmdSeats(h.env, [h.repo], ["reset"])).toBe(0);
    expect(h.env.state.seats("r")).toEqual({});
    expect(await cmdSeats(h.env, [h.repo], ["work", "x"])).toBe(2);
    expect(await cmdSeats(h.env, [h.repo], ["cap", "1"])).toBe(2);
  });

  test("a raise on a paused repo starts nothing", async () => {
    const h = await harness();
    h.env.state.pause("r", "x");
    await cmdSeats(h.env, [h.repo], ["work", "5"]);
    expect(h.env.spawned).toEqual([]);
    expect(out(h)).toContain("after resume");
  });

  test("start records this pane's workspace and takes it from another repo", async () => {
    const h = await harness();
    h.env.state.setWorkspace("s", "w7");
    const other = { ...h.repo, id: "s" };
    expect(await cmdStart(h.env, [h.repo], [], [h.repo, other], { HERDR_WORKSPACE_ID: "w7", HERDR_PANE_ID: "w7:p4" })).toBe(0);
    expect(h.env.state.workspace("r")).toBe("w7");
    expect(h.env.state.anchorPane("r")).toBe("w7:p4"); // new workers open in this pane's tab
    expect(h.env.state.workspace("s")).toBeNull();
    expect(JSON.parse(h.env.lines.at(-1)!)).toEqual({ repo: "r", minutes: h.repo.loop_minutes, workspace: "w7", pane: "w7:p4" });
    expect(await cmdStart(h.env, [h.repo], [], [h.repo], {})).toBe(2); // not in a herdr pane
  });
});
