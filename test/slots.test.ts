// The slot table: durable, within its seats, and safe when several processes
// write it at once. A lost update would start workers past the seat limit.

import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../src/config/load.ts";
import type { RepoConfig } from "../src/config/schema.ts";
import { LockBusy, WorkBusy } from "../src/state/lock.ts";
import {
  ACTIVE,
  briefFile,
  HELD,
  LOST,
  outcomePath,
  PASSIVE,
  portPair,
  REVIEW,
  slotFile,
  State,
  Table,
  type ClaimRequest,
} from "../src/state/slots.ts";

const PORTS = { ux_base: 5173, mock_base: 5099, stride: 100 };
const WORKER = join(import.meta.dir, "helpers", "claim-worker.ts");

const tmp = () => mkdtempSync(join(tmpdir(), "agent-dev-slots-"));

describe("ports", () => {
  test("the first three pairs are the documented values", () => {
    expect(portPair(PORTS, 0)).toEqual([5173, 5099]);
    expect(portPair(PORTS, 1)).toEqual([5273, 5199]);
    expect(portPair(PORTS, 2)).toEqual([5373, 5299]);
  });

  test("no port repeats across a large number of slots", () => {
    const flat = Array.from({ length: 24 }, (_, i) => portPair(PORTS, i)).flat();
    expect(new Set(flat).size).toBe(flat.length);
  });
});

describe("claiming", () => {
  let table: Table;
  const claim = (jobId: string, over: Partial<ClaimRequest> = {}) =>
    table.claim({ repo: "r", jobId, cap: 2, ceiling: 8, ports: PORTS, ...over });

  beforeEach(() => {
    table = new Table(join(tmp(), "slots.json"));
  });

  test("the first claim gets index 0 and the base ports; the second the next pair", async () => {
    const a = await claim("1");
    const b = await claim("2");
    expect([a!.index, a!.uxPort, a!.mockPort]).toEqual([0, 5173, 5099]);
    expect([b!.index, b!.uxPort, b!.mockPort]).toEqual([1, 5273, 5199]);
  });

  test("a new slot starts held, active, an issue, with no PR", async () => {
    const s = await claim("1", { title: "T", url: "u", origin: { kind: "ado" } });
    expect(s).toMatchObject({ state: HELD, phase: ACTIVE, kind: "issue", pr: null, title: "T", url: "u", origin: { kind: "ado" } });
  });

  test("claiming past the cap returns null", async () => {
    await claim("1");
    await claim("2");
    expect(await claim("3")).toBeNull();
  });

  test("a cap above three still claims", async () => {
    for (let n = 0; n < 6; n++) expect(await claim(String(n), { cap: 6 })).not.toBeNull();
    expect((await table.load()).length).toBe(6);
  });

  test("release frees the index for reuse", async () => {
    await claim("1", { cap: 1 });
    expect((await table.release(0))!.jobId).toBe("1");
    const s = await claim("2", { cap: 1 });
    expect([s!.index, s!.jobId]).toEqual([0, "2"]);
  });

  test("the same job is never claimed twice", async () => {
    await claim("1", { cap: 3 });
    expect(await claim("1", { cap: 3 })).toBeNull();
  });

  test("the same id may be an issue and a review at once", async () => {
    expect(await claim("5")).not.toBeNull();
    expect(await claim("5", { kind: REVIEW })).not.toBeNull();
    expect(await claim("5")).toBeNull();
  });

  test("seats are per repo; slot numbers and ports are shared by all repos", async () => {
    await claim("1", { repo: "a" });
    await claim("2", { repo: "a" });
    const b1 = await claim("1", { repo: "b" });
    const b2 = await claim("2", { repo: "b" });
    expect([b1!.index, b2!.index]).toEqual([2, 3]);
    expect(await claim("3", { repo: "a" })).toBeNull();
  });

  test("a passive slot frees its seat but still counts toward the ceiling", async () => {
    const a = await claim("1");
    await claim("2");
    expect(await claim("3")).toBeNull();
    await table.setPhase(a!.index, PASSIVE);
    expect(await claim("3")).not.toBeNull();

    const t2 = new Table(join(tmp(), "slots.json"));
    for (let n = 0; n < 4; n++) {
      const s = await t2.claim({ repo: "r", jobId: String(n), cap: 2, ceiling: 4, ports: PORTS });
      await t2.setPhase(s!.index, PASSIVE);
    }
    expect(await t2.claim({ repo: "r", jobId: "5", cap: 2, ceiling: 4, ports: PORTS })).toBeNull();
  });

  test("reviews have their own seats and never take a work seat", async () => {
    await claim("1");
    await claim("2");
    expect(await claim("77", { kind: REVIEW, reviewCap: 1 })).not.toBeNull();
    expect(await claim("78", { kind: REVIEW, reviewCap: 1 })).toBeNull();
    expect(await claim("1", { repo: "q" })).not.toBeNull();
  });

  test("zero seats turns that kind of work off, and only that kind", async () => {
    expect(await claim("1", { cap: 0 })).toBeNull();
    expect(await claim("77", { kind: REVIEW, reviewCap: 0 })).toBeNull();
    expect(await claim("78", { kind: REVIEW, cap: 0, reviewCap: 1 })).not.toBeNull();
  });

  test("a cap lowered below the active count claims nothing", async () => {
    await claim("1");
    await claim("2");
    expect(await claim("3", { cap: 1 })).toBeNull();
  });

  test("the table survives a new Table object", async () => {
    await claim("1");
    expect((await new Table(table.path).load()).map((s) => s.jobId)).toEqual(["1"]);
  });

  test("a missing or empty file reads as an empty table", async () => {
    expect(await new Table(join(tmp(), "none.json")).load()).toEqual([]);
    const empty = join(tmp(), "empty.json");
    writeFileSync(empty, "  \n");
    expect(await new Table(empty).load()).toEqual([]);
  });

  test("a row from an older version loads, its unknown keys dropped and new keys defaulted", async () => {
    writeFileSync(table.path, JSON.stringify([{ index: 7, repo: "r", jobId: "9", uxPort: 1, mockPort: 2, pos: 0 }]));
    const [s] = await table.load();
    expect(s).toMatchObject({ index: 7, jobId: "9", phase: ACTIVE, state: HELD });
    expect("pos" in s!).toBe(false);
  });

  test("a damaged table fails loudly, naming the file", async () => {
    writeFileSync(table.path, "{not json");
    await expect(table.load()).rejects.toThrow("slots.json");
    writeFileSync(table.path, JSON.stringify([{ index: "zero" }]));
    await expect(table.load()).rejects.toThrow("slots.json");
  });

  test("a save leaves no temp file behind", async () => {
    await claim("1");
    await claim("2");
    expect(readdirSync(join(table.path, "..")).sort()).toEqual(["slots.json"]);
  });
});

describe("updates", () => {
  let table: Table;
  beforeEach(() => {
    table = new Table(join(tmp(), "slots.json"));
  });
  const one = async () => (await table.claim({ repo: "r", jobId: "1", cap: 2, ceiling: 8, ports: PORTS, title: "T", url: "u" }))!;

  test("attachPane records pane, agent, branch and worktree; findByPane finds it", async () => {
    const s = await one();
    await table.attachPane(s.index, { paneId: "w1:p3", agent: "r-issue-1", branch: "b", worktree: "C:/wt/x" });
    expect(await table.findByPane("w1:p3")).toMatchObject({ jobId: "1", agent: "r-issue-1", branch: "b", worktree: "C:/wt/x" });
    expect(await table.findByPane("wZ:p99")).toBeNull();
    await table.attachPane(s.index, { paneId: "w1:p4", agent: "a2" }); // no branch: keeps the old one
    expect(await table.findByPane("w1:p4")).toMatchObject({ branch: "b", worktree: "C:/wt/x" });
  });

  test("setPr and findByJob", async () => {
    const s = await one();
    await table.setPr(s.index, 42);
    expect(await table.findByJob("r", "1")).toMatchObject({ pr: 42, title: "T", url: "u" });
    expect(await table.findByJob("r", "1", REVIEW)).toBeNull();
  });

  test("setPrompted, setNotesSeen and mark change only their own field", async () => {
    const s = await one();
    await table.setPrompted(s.index, "review:abc");
    await table.setNotesSeen(s.index, "2026-12-07T10:00:00Z");
    await table.mark(s.index, LOST);
    expect(await table.findByJob("r", "1")).toMatchObject({ prompted: "review:abc", notesSeen: "2026-12-07T10:00:00Z", state: LOST });
  });

  test("setGate records the merge gate's last word and the Copilot wait", async () => {
    const s = await one();
    expect((await table.load())[0]).toMatchObject({ gateState: "", gateMinutes: 0 });
    await table.setGate(s.index, "waiting-copilot", 42);
    expect((await table.load())[0]).toMatchObject({ gateState: "waiting-copilot", gateMinutes: 42 });
  });

  test("becoming active again clears a nudge; staying active keeps it", async () => {
    const s = await one();
    await table.setNudged(s.index, "2026-09-30T10:00:00Z");
    await table.setPhase(s.index, ACTIVE);
    expect((await table.load())[0]!.nudgedAt).toBe("2026-09-30T10:00:00Z");
    await table.setPhase(s.index, PASSIVE);
    await table.setPhase(s.index, ACTIVE);
    expect((await table.load())[0]!.nudgedAt).toBe("");
  });

  test("a working status clears a nudge; idle keeps it", async () => {
    const s = await one();
    await table.setNudged(s.index, "2026-09-30T10:00:00Z");
    await table.setAgentStatus(s.index, "idle", "2026-09-30T10:05:00Z");
    expect((await table.load())[0]).toMatchObject({ nudgedAt: "2026-09-30T10:00:00Z", agentStatus: "idle", statusAt: "2026-09-30T10:05:00Z" });
    await table.setAgentStatus(s.index, "working", "2026-09-30T10:06:00Z");
    expect((await table.load())[0]!.nudgedAt).toBe("");
  });

  test("a stale pane id leaves the slot's new occupant alone", async () => {
    const s = await one();
    await table.attachPane(s.index, { paneId: "w1:p1", agent: "a" });
    await table.release(s.index);
    const again = (await table.claim({ repo: "r", jobId: "2", cap: 1, ceiling: 8, ports: PORTS }))!;
    await table.attachPane(again.index, { paneId: "w1:p2", agent: "b" });
    expect(await table.release(again.index, "w1:p1")).toBeNull();
    await table.mark(again.index, LOST, "w1:p1");
    await table.setPhase(again.index, PASSIVE, "w1:p1");
    expect((await table.load()).map((r) => [r.jobId, r.state, r.phase])).toEqual([["2", HELD, ACTIVE]]);
  });
});

describe("paths in the worktree", () => {
  test("slot, brief and outcome files live in the worktree's .agent-dev folder", () => {
    expect(slotFile("C:/wt/x").replace(/\\/g, "/")).toBe("C:/wt/x/.agent-dev/slot.json");
    expect(briefFile("C:/wt/x").replace(/\\/g, "/")).toBe("C:/wt/x/.agent-dev/brief.md");
    expect(outcomePath({ worktree: "C:/wt/x" }).replace(/\\/g, "/")).toBe("C:/wt/x/.agent-dev/outcome.json");
  });

  test("a slot with no worktree yet has no outcome path", () => {
    expect(() => outcomePath({ worktree: "" })).toThrow(/no worktree/);
  });
});

describe("many writers at once", () => {
  test("claims from one process never exceed the cap", async () => {
    const table = new Table(join(tmp(), "slots.json"));
    const got = await Promise.all(
      Array.from({ length: 12 }, (_, n) => table.claim({ repo: "r", jobId: String(n), cap: 3, ceiling: 12, ports: PORTS })),
    );
    const granted = got.filter((s) => s !== null);
    expect(granted.length).toBe(3);
    expect(new Set(granted.map((s) => s!.index)).size).toBe(3);
    expect((await table.load()).length).toBe(3);
  });

  test("claims from twelve separate processes never exceed the cap", async () => {
    const path = join(tmp(), "slots.json");
    const procs = Array.from({ length: 12 }, (_, n) =>
      Bun.spawn([process.execPath, WORKER, path, String(n)], { stdout: "pipe", stderr: "pipe" }),
    );
    const out = await Promise.all(
      procs.map(async (p) => {
        const [text, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        if (code !== 0) throw new Error(`worker exited ${code}: ${err}`);
        return text.trim();
      }),
    );
    const granted = out.filter((o) => o !== "none");
    expect(out.length).toBe(12);
    expect(granted.sort()).toEqual(["0", "1", "2"]);
    const rows = JSON.parse(readFileSync(path, "utf8"));
    expect(rows.length).toBe(3);
  }, 30_000);
});

describe("state folder files", () => {
  let dir: string;
  let state: State;
  beforeEach(() => {
    dir = tmp();
    state = new State(dir);
  });
  const repo = (id: string, cap: number) => ({ id, cap, review_cap: 1 }) as unknown as RepoConfig;

  test("the table lives in the state folder", () => {
    expect(state.table().path).toBe(join(dir, "slots.json"));
  });

  test("file names make any repo id safe", () => {
    expect(state.pausePath("a b/c")).toBe(join(dir, "PAUSE-a-b-c"));
    expect(state.seatsPath("fusion")).toBe(join(dir, "SEATS-fusion.json"));
  });

  test("pause and resume", () => {
    expect(state.paused("r")).toBeNull();
    state.pause("r", "2026-12-07T10:00:00Z release freeze");
    expect(state.paused("r")).toBe("2026-12-07T10:00:00Z release freeze");
    expect(state.paused("s")).toBeNull();
    state.resume("r");
    state.resume("r"); // twice is fine
    expect(state.paused("r")).toBeNull();
  });

  test("no seats file changes nothing", () => {
    const repos = [repo("r", 2)];
    expect(state.withSeats(repos)).toEqual(repos);
  });

  test("a seats file overrides its own repo, only the keys it names, until reset", () => {
    state.setSeats("r", { review_cap: 0 });
    const [r, s] = state.withSeats([repo("r", 2), repo("s", 3)]);
    expect([r!.cap, r!.review_cap]).toEqual([2, 0]);
    expect([s!.cap, s!.review_cap]).toEqual([3, 1]);
    state.resetSeats("r");
    expect(state.seats("r")).toEqual({});
  });

  test("a seats file with only review_cap reads", () => {
    writeFileSync(state.seatsPath("fusion"), '{"review_cap": 4}\n');
    expect(state.seats("fusion")).toEqual({ review_cap: 4 });
  });

  test("a bad seats file fails loudly, naming the file and the key", () => {
    const cases: Array<[string, string]> = [
      ['{"ceiling": 3}', "ceiling"],
      ['{"cap": -1}', "cap"],
      ['{"cap": "2"}', "cap"],
      ['{"review_cap": true}', "review_cap"],
      ['{"cap": 1.5}', "cap"],
      ["[1]", "SEATS-r.json"],
      ["{not json", "SEATS-r.json"],
    ];
    for (const [text, key] of cases) {
      writeFileSync(state.seatsPath("r"), text);
      let err: unknown;
      try {
        state.seats("r");
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain(key);
      expect((err as Error).message).toContain("SEATS-r.json");
    }
  });

  test("the recorded workspace is written whole, read back, and removed", () => {
    expect(state.workspace("r")).toBeNull();
    state.setWorkspace("r", "w7");
    expect(state.workspace("r")).toBe("w7");
    expect(readdirSync(dir)).toEqual(["WORKSPACE-r"]);
    state.setWorkspace("r", null);
    expect(state.workspace("r")).toBeNull();
  });

  test("the loop's pane is recorded with the workspace; a record from before has none", () => {
    state.setWorkspace("r", "w7", "w7:p3");
    expect([state.workspace("r"), state.anchorPane("r")]).toEqual(["w7", "w7:p3"]);
    writeFileSync(state.workspacePath("r"), "w7\n"); // written before the pane was recorded
    expect([state.workspace("r"), state.anchorPane("r")]).toEqual(["w7", null]);
    state.setWorkspace("r", "w7", "w7:p3");
    state.setWorkspace("r", null);
    expect(state.anchorPane("r")).toBeNull();
  });

  test("one work run per repo: a second waits, then gives up; another repo is not held up", async () => {
    await state.workLock("r", async () => {
      const err = await state.workLock("r", async () => 1, 200).catch((e) => e);
      expect(err).toBeInstanceOf(WorkBusy);
      expect(err.message).toContain("another work run on r");
      expect(await state.workLock("s", async () => "s ran", 200)).toBe("s ran");
    });
    expect(await state.workLock("r", async () => "free again", 200)).toBe("free again");
  });

  test("a busy lock inside the work run is reported as itself, not as a second work run", async () => {
    const inner = new LockBusy("slots.lock is still held");
    const err = await state.workLock("r", async () => { throw inner; }).catch((e) => e);
    expect(err).toBe(inner);
  });
});
