// The promoting agent: when a seat is free and nothing is ready, move ONE
// not-ready item to ready, then claim it and start its worker in the same run.
// The tool's checks are a hard limit on whatever the agent picks; when the
// agent fails, the tool applies the order itself.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "../src/boards/types.ts";
import { runWork } from "../src/engine/lifecycle.ts";
import { agentArgv, candidates, eligibleWhy, parsePick, promoteHooks, promoteOne, ruleOrder, type AskAgent } from "../src/engine/promote.ts";
import { gitMust, harness, job, type Harness } from "./helpers/engine.ts";

const PICK_ON = "  agent = true\n  agent_model = \"sonnet\"\n";

function item(id: string, over: Partial<Job> = {}): Job {
  return job(id, { type: "Product Backlog Item", state: "New", tags: ["fusion", "ready"], ...over });
}

async function ready(over: { pick?: string } = {}) {
  const h = await harness({ pick: over.pick ?? PICK_ON });
  h.env.state.setWorkspace("r", "w1");
  await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
  return h;
}

const fixed = (answer: string | Error): AskAgent & { prompts: string[] } => {
  const f = (async (prompt: string): Promise<string> => {
    f.prompts.push(prompt);
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as AskAgent & { prompts: string[] };
  f.prompts = [];
  return f;
};

describe("which items can be promoted", () => {
  test("each check, with the reason it fails", async () => {
    const h = await ready();
    const done = new Map([["900", { type: "Product Backlog Item", state: "Done" }], ["901", { type: "Bug", state: "Committed" }]]);
    const why = (j: Job) => eligibleWhy(h.repo, h.repo.source[0]!, j, done);
    expect(why(item("1"))).toBe("");
    expect(why(item("2", { tags: ["fusion"] }))).toContain("no 'ready' tag");
    expect(why(item("3", { tags: ["fusion", "ready", "Blocked"] }))).toContain("held by 'blocked'");
    expect(why(item("4", { tags: ["ready"] }))).toContain("no 'fusion' tag");
    expect(why(item("5", { type: "Task" }))).toContain("not a listed type");
    expect(why(item("6", { state: "Committed" }))).toContain("not in its not-ready stage");
    expect(why(item("7", { predecessors: ["900"] }))).toBe("");
    expect(why(item("8", { predecessors: ["901"] }))).toContain("waits on 901");
    expect(why(item("9", { predecessors: ["999"] }))).toContain("waits on 999"); // unreadable: never assumed done
  });

  test("candidates reads the board, checks predecessors' states, and keeps only passing items", async () => {
    const h = await ready();
    h.board.notReady = [item("1"), item("2", { predecessors: ["900"] }), item("3", { tags: ["fusion"] })];
    h.board.stateOf.set("900", { type: "Task", state: "Done" }); // an unlisted type: Done like the listed types
    const out = await candidates(h.env, h.repo);
    expect(out.map((j) => j.id)).toEqual(["1", "2"]);
    expect(h.board.named("states")[0]![1]).toEqual(["900"]);
  });
});

describe("the order", () => {
  test("release date first (when on), then lower priority, then most direct successors, then lower id", () => {
    const repo = (async () => (await ready()).repo)();
    return repo.then((r) => {
      const jobs = [
        item("50", { priority: "1" }),
        item("40", { priority: "2", releaseDate: "2027-02-01" }),
        item("30", { priority: "9", releaseDate: "2027-01-15" }),
        item("20", { priority: "1", successors: ["a", "b"] }),
        item("10", { priority: "1", successors: ["a", "b"] }),
        item("60", { priority: "" }),
      ];
      expect(ruleOrder(r, jobs).map((j) => j.id)).toEqual(["30", "40", "10", "20", "50", "60"]);
      r.pick.release_date_first = false;
      expect(ruleOrder(r, jobs).map((j) => j.id)).toEqual(["10", "20", "50", "40", "30", "60"]);
    });
  });
});

describe("the agent", () => {
  test("its command is a hidden one-shot Claude with no tools, on the configured model", async () => {
    const h = await ready();
    expect(agentArgv(h.repo, "PROMPT")).toEqual(["claude", "-p", "PROMPT", "--model", "sonnet", "--output-format", "text", "--tools", "", "--no-session-persistence", "--strict-mcp-config"]);
  });

  test("its answer is the JSON object in its reply", () => {
    expect(parsePick('Sure.\n{"id": "12", "reason": "release 12 Dec"}\n')).toEqual({ id: "12", reason: "release 12 Dec" });
    expect(parsePick("```json\n{\"id\": 12, \"reason\": \"x\"}\n```")).toEqual({ id: "12", reason: "x" });
    expect(parsePick("no idea")).toBeNull();
  });
});

describe("promoteOne", () => {
  test("the agent's pick is checked, promoted, commented with its reason, and the facts are kept", async () => {
    const h = await ready();
    h.board.notReady = [item("1", { priority: "5" }), item("2", { priority: "1" })];
    const ask = fixed('{"id": "1", "reason": "Promoted: release 12 Dec"}');
    const got = await promoteOne(h.env, h.repo, ask);
    expect(got).toMatchObject({ job: { id: "1" }, by: "agent" });
    expect(h.board.named("promote")[0]).toEqual(["promote", "1"]);
    expect(h.board.named("comment")[0]).toEqual(["comment", "1", "Promoted by agent-dev: Promoted: release 12 Dec"]);
    const facts = JSON.parse(readFileSync(join(h.env.dirs.state, "promote-r", "facts.json"), "utf8"));
    expect(facts.candidates.map((c: { id: string }) => c.id)).toEqual(["2", "1"]); // in rule order
    expect(ask.prompts[0]).toContain('"id": "2"');
    expect(existsSync(join(h.env.dirs.state, "promote-r", "pick.json"))).toBe(true);
  });

  test("a pick that is not a candidate is asked again once, then the rule decides", async () => {
    const h = await ready();
    h.board.notReady = [item("1", { priority: "5" }), item("2", { priority: "1" })];
    const ask = fixed('{"id": "999", "reason": "made up"}');
    const got = await promoteOne(h.env, h.repo, ask);
    expect(ask.prompts.length).toBe(2);
    expect(got).toMatchObject({ job: { id: "2" }, by: "rule" });
    expect(String(h.board.named("comment")[0]![2])).toContain("by rule");
  });

  test("an agent that fails or says nothing useful falls back to the rule", async () => {
    for (const answer of [new Error("timed out"), "I cannot decide"]) {
      const h = await ready();
      h.board.notReady = [item("1", { priority: "5" }), item("2", { priority: "1" })];
      expect((await promoteOne(h.env, h.repo, fixed(answer)))!.by).toBe("rule");
      expect(h.board.named("promote")[0]).toEqual(["promote", "2"]);
    }
  });

  test("no candidates: nothing is promoted and the agent is not asked", async () => {
    const h = await ready();
    h.board.notReady = [item("1", { tags: ["fusion"] })];
    const ask = fixed('{"id": "1", "reason": "x"}');
    expect(await promoteOne(h.env, h.repo, ask)).toBeNull();
    expect(ask.prompts).toEqual([]);
    expect(h.board.named("promote")).toEqual([]);
  });

  test("an item that moved before the promote (ClaimLost) is skipped, not an error", async () => {
    const h = await ready();
    h.board.notReady = [item("1")];
    h.board.fail.promote = new (await import("../src/boards/types.ts")).ClaimLost("moved");
    expect(await promoteOne(h.env, h.repo, fixed('{"id":"1","reason":"x"}'))).toBeNull();
  });
});

describe("in a work run", () => {
  test("a free seat and nothing ready: promote one, then claim it and start its worker in the same run", async () => {
    const h = await ready();
    h.board.notReady = [item("7")];
    const c = await runWork(h.env, [h.repo], { eligible: [], decisions: [], toReview: [] }, promoteHooks(h.env, h.repo, fixed('{"id":"7","reason":"only one"}')));
    expect(c).toMatchObject({ promoted: 1, dispatched: 1 });
    expect(h.board.calls.map((x) => x[0])).toEqual(["fetchNotReady", "promote", "comment", "claim"]);
    expect((await h.env.state.table().load())[0]!.jobId).toBe("7");
  });

  test("a ready item waiting, no free seat, or the setting off: nothing is promoted", async () => {
    const h = await ready();
    h.board.notReady = [item("7")];
    await runWork(h.env, [h.repo], { eligible: [job("1")], decisions: [], toReview: [] }, promoteHooks(h.env, h.repo, fixed('{"id":"7","reason":"x"}')));
    expect(h.board.named("promote")).toEqual([]);

    const full = await ready();
    full.repo.cap = 0;
    full.board.notReady = [item("7")];
    await runWork(full.env, [full.repo], { eligible: [], decisions: [], toReview: [] }, promoteHooks(full.env, full.repo, fixed('{"id":"7","reason":"x"}')));
    expect(full.board.calls).toEqual([]);

    const off = await ready({ pick: "  agent = false\n" });
    off.board.notReady = [item("7")];
    await runWork(off.env, [off.repo], { eligible: [], decisions: [], toReview: [] }, promoteHooks(off.env, off.repo, fixed('{"id":"7","reason":"x"}')));
    expect(off.board.calls).toEqual([]);
  });

  test("a paused repo, or a run that dispatched an item already, promotes nothing", async () => {
    const h = await ready();
    h.repo.cap = 3;
    h.board.notReady = [item("7")];
    const c = await runWork(h.env, [h.repo], { eligible: [job("1")], decisions: [], toReview: [] }, promoteHooks(h.env, h.repo, fixed('{"id":"7","reason":"x"}')));
    expect([c.dispatched, c.promoted]).toEqual([1, 0]);
  });
});

export type { Harness };
