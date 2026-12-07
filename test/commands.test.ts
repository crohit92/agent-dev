// The engine's commands, end to end over the fakes: exit codes, the work
// lock, pause, a repo with no workspace yet, and the dashboard's JSON.

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "../src/config/load.ts";
import { cmdAnswerWith, cmdBoardWith, cmdDecisionsWith, cmdStatusWith, cmdSweepWith, cmdWorkWith, type CommandDeps } from "../src/engine/commands.ts";
import { dispatchOne } from "../src/engine/dispatch.ts";
import type { Queue } from "../src/engine/queue.ts";
import { gitMust, harness, job, type Harness } from "./helpers/engine.ts";

const EMPTY: Queue = { eligible: [], decisions: [], toReview: [] };

async function deps(h: Harness, q: Queue = EMPTY, over: Partial<CommandDeps> = {}): Promise<CommandDeps & { built: number }> {
  const d: CommandDeps & { built: number } = {
    built: 0,
    env: h.env,
    loadRepos: () => [h.repo],
    buildQueue: async (): Promise<Queue> => {
      d.built++;
      return q;
    },
    ...over,
  };
  return d;
}

describe("work", () => {
  test("drives one repo: more than one, or none, is a usage error", async () => {
    const h = await harness();
    const d = await deps(h, EMPTY, { loadRepos: () => [h.repo, { ...h.repo, id: "s", path: `${h.repo.path}-s` }] });
    expect(await cmdWorkWith(d, [])).toBe(2);
    expect(await cmdWorkWith(await deps(h), ["--repo", "r"])).not.toBe(2);
  });

  test("exit 1 when nothing moved, 0 when something did, 2 when something failed", async () => {
    const h = await harness();
    h.env.state.setWorkspace("r", "w1");
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    expect(await cmdWorkWith(await deps(h), ["--repo", "r"])).toBe(1);
    expect(await cmdWorkWith(await deps(h, { ...EMPTY, eligible: [job("1")] }), ["--repo", "r"])).toBe(0);
    h.term.fail.startAgent = new Error("x");
    expect(await cmdWorkWith(await deps(h, { ...EMPTY, eligible: [job("2")] }), ["--repo", "r"])).toBe(2);
    expect(h.env.lines.at(-1)).toMatch(/^r: dispatched \d+, prompted \d+, swept \d+, merged \d+, failed \d+, promoted \d+$/);
  });

  test("a paused repo reads no board and claims nothing, but still sweeps and drives", async () => {
    const h = await harness();
    h.env.state.setWorkspace("r", "w1");
    h.env.state.pause("r", "2026-12-07 freeze");
    const d = await deps(h, { ...EMPTY, eligible: [job("1")] });
    await cmdWorkWith(d, ["--repo", "r"]);
    expect(d.built).toBe(0);
    expect(h.env.lines.join("\n")).toContain("r paused (2026-12-07 freeze)");
  });

  test("no recorded workspace: claims nothing, and says how to start", async () => {
    const h = await harness();
    const d = await deps(h, { ...EMPTY, eligible: [job("1")] });
    await cmdWorkWith(d, ["--repo", "r"]);
    expect(d.built).toBe(0);
    expect(h.env.lines.join("\n")).toContain("/agent-dev start");
  });

  test("the seats override applies", async () => {
    const h = await harness();
    h.env.state.setWorkspace("r", "w1");
    h.env.state.setSeats("r", { cap: 0 });
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    await cmdWorkWith(await deps(h, { ...EMPTY, eligible: [job("1")] }), ["--repo", "r"]);
    expect(h.board.named("claim")).toEqual([]);
  });

  test("a second run on the same repo while one holds the lock moves nothing", async () => {
    const h = await harness();
    let inner = -1;
    await h.env.state.workLock("r", async () => {
      const d = await deps(h);
      d.env = { ...h.env, state: h.env.state };
      inner = await cmdWorkWith(d, ["--repo", "r"], 100);
    });
    expect(inner).toBe(1);
    expect(h.env.lines.join("\n")).toContain("this run moved nothing");
  });

  test("a config failure is exit 2", async () => {
    const h = await harness();
    const d = await deps(h, EMPTY, { loadRepos: () => { throw new ConfigError("bad key"); } });
    expect(await cmdWorkWith(d, ["--repo", "r"])).toBe(2);
    expect(h.env.errors.join("\n")).toContain("bad key");
  });
});

describe("sweep, status, board, decisions, answer", () => {
  async function withSlot() {
    const h = await harness();
    h.env.state.setWorkspace("r", "w1");
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    const s = (await dispatchOne(h.env, h.repo, job("12"), "issue", ["w1", null]))!;
    return { h, s };
  }

  test("sweep: 0 swept something, 1 nothing, 2 bad usage", async () => {
    const { h, s } = await withSlot();
    expect(await cmdSweepWith(await deps(h), ["--nope"])).toBe(2);
    expect(await cmdSweepWith(await deps(h), [])).toBe(1);
    writeFileSync(join(s.worktree, ".agent-dev", "outcome.json"), JSON.stringify({ status: "done" }));
    expect(await cmdSweepWith(await deps(h), [])).toBe(0);
  });

  test("status prints the report and puts badges on the recorded workspace", async () => {
    const { h } = await withSlot();
    expect(await cmdStatusWith(await deps(h), [])).toBe(0);
    expect(h.env.lines.join("\n")).toContain("r: active 1/2");
    expect(h.term.named("reportMetadata")[0]).toEqual(["reportMetadata", "w1", { active: "1/2", total: "1/8" }]);
  });

  test("board is local files only: JSON with the table path, repos and slots, and no herdr call", async () => {
    const { h } = await withSlot();
    h.term.calls = [];
    expect(await cmdBoardWith(await deps(h), [])).toBe(0);
    const doc = JSON.parse(h.env.lines.at(-1)!);
    expect(doc.table).toBe(join(h.env.dirs.state, "slots.json"));
    expect(doc.slots[0].jobId).toBe("12");
    expect(h.term.calls).toEqual([]);
  });

  test("decisions: JSON, exit 0 with some and 1 with none", async () => {
    const { h } = await withSlot();
    expect(await cmdDecisionsWith(await deps(h), [])).toBe(1);
    expect(await cmdDecisionsWith(await deps(h, { ...EMPTY, decisions: [job("9")] }), [])).toBe(0);
    expect(JSON.parse(h.env.lines.at(-1)!)[0].id).toBe("9");
  });

  test("answer: needs repo, id and text", async () => {
    const { h } = await withSlot();
    expect(await cmdAnswerWith(await deps(h), ["r", "9"])).toBe(2);
    expect(await cmdAnswerWith(await deps(h), ["r", "9", "go", "ahead"])).toBe(0);
    expect(h.board.named("comment")[0]).toEqual(["comment", "9", "Decision: go ahead"]);
  });
});
