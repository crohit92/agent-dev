// The queue: what can be started now, what waits on a person, what needs a
// review. Exit codes are three-way, and broken never reads as empty.

import { describe, expect, test } from "bun:test";
import { boardFor } from "../src/boards/registry.ts";
import { emptyJob, SourceError, type BoardSource, type Job } from "../src/boards/types.ts";
import { ConfigError } from "../src/config/load.ts";
import { selectRepos } from "../src/config/select.ts";
import { buildQueue, cmdQueue, rank } from "../src/engine/queue.ts";
import { repoConfig, SRC } from "./helpers/repo.ts";

const job = (id: string, over: Partial<Job> = {}) =>
  emptyJob({ id, repo: "r", type: "Bug", state: "Committed", tags: ["fusion"], origin: SRC, ...over });

function board(jobs: Job[] | Error): () => BoardSource {
  return () =>
    ({
      kind: "ado",
      fetchReady: async () => {
        if (jobs instanceof Error) throw jobs;
        return jobs;
      },
    }) as unknown as BoardSource;
}

const REPO = repoConfig();

describe("buildQueue", () => {
  test("plain ready jobs are eligible", async () => {
    const q = await buildQueue([REPO], { boardFor: board([job("1"), job("2")]) });
    expect(q.eligible.map((j) => j.id)).toEqual(["1", "2"]);
    expect(q.decisions).toEqual([]);
  });

  test("the decision tag moves a job to decisions; other hold tags drop it", async () => {
    const q = await buildQueue([REPO], {
      boardFor: board([
        job("1", { tags: ["fusion", "needs-decision"] }),
        job("2", { tags: ["Blocked"] }),
        job("3"),
        job("4", { tags: ["blocked", "needs-decision"] }),
      ]),
    });
    expect(q.eligible.map((j) => j.id)).toEqual(["3"]);
    expect(q.decisions.map((j) => j.id)).toEqual(["1"]);
  });

  test("tags are read from the project file, never written in code", async () => {
    const repo = repoConfig();
    repo.pick.hold_tags = ["on-hold"];
    repo.decision_tag = "ask-me";
    const q = await buildQueue([repo], {
      boardFor: board([
        job("1", { tags: ["needs-decision"] }),
        job("2", { tags: ["blocked"] }),
        job("3", { tags: ["on-hold"] }),
        job("4", { tags: ["ASK-ME"] }),
      ]),
    });
    expect(q.eligible.map((j) => j.id)).toEqual(["1", "2"]);
    expect(q.decisions.map((j) => j.id)).toEqual(["4"]);
  });

  test("empty tag keys hold nothing back", async () => {
    const repo = repoConfig();
    repo.pick.hold_tags = [];
    repo.decision_tag = "";
    const q = await buildQueue([repo], { boardFor: board([job("1", { tags: ["blocked", "needs-decision"] })]) });
    expect(q.eligible.map((j) => j.id)).toEqual(["1"]);
  });

  test("ranked by priority: lower first, no value last, ties keep board order", async () => {
    const q = await buildQueue([REPO], {
      boardFor: board([job("a", { priority: "" }), job("b", { priority: "20" }), job("c", { priority: "5" }), job("d", { priority: "20" })]),
    });
    expect(q.eligible.map((j) => j.id)).toEqual(["c", "b", "d", "a"]);
  });

  test("with a priority order, listed values in list order and others last", async () => {
    const repo = repoConfig();
    repo.pick.priority_order = ["High", "Medium", "Low"];
    const q = await buildQueue([repo], {
      boardFor: board([job("a", { priority: "Low" }), job("b", { priority: "Odd" }), job("c", { priority: "High" }), job("d", { priority: "Low" })]),
    });
    expect(q.eligible.map((j) => j.id)).toEqual(["c", "a", "d", "b"]);
  });

  test("no priority field keeps the board's order", async () => {
    const repo = repoConfig();
    repo.pick.priority_field = "";
    const q = await buildQueue([repo], { boardFor: board([job("a", { priority: "9" }), job("b", { priority: "1" })]) });
    expect(q.eligible.map((j) => j.id)).toEqual(["a", "b"]);
  });

  test("the sort spans a repo's sources but never mixes repos", async () => {
    const r1 = repoConfig();
    r1.source = [SRC, { ...SRC, tag: "other" }];
    const r2 = { ...repoConfig(), id: "s" };
    let n = 0;
    const answers = [[job("1", { priority: "9" })], [job("2", { priority: "1" })], [job("3", { repo: "s", priority: "0" })]];
    const q = await buildQueue([r1, r2], {
      boardFor: () => ({ kind: "ado", fetchReady: async () => answers[n++]! }) as unknown as BoardSource,
    });
    expect(q.eligible.map((j) => j.id)).toEqual(["2", "1", "3"]);
  });

  test("PRs to review are collected separately", async () => {
    const pr = emptyJob({ id: "77", repo: "r", kind: "pr" });
    const q = await buildQueue([REPO], { boardFor: board([]), reviews: async () => [pr] });
    expect(q.toReview).toEqual([pr]);
  });

  test("a board that cannot be read fails the whole build", async () => {
    await expect(buildQueue([REPO], { boardFor: board(new Error("HTTP 403")) })).rejects.toThrow("HTTP 403");
  });

  test("rank puts an unreadable number last", () => {
    expect(rank(REPO, job("1", { priority: "x" }))).toEqual([1, 0]);
    expect(rank(REPO, job("1", { priority: "2.5" }))).toEqual([0, 2.5]);
  });
});

describe("registry", () => {
  test("ado has an adapter; any other kind fails, naming it", () => {
    expect(boardFor(SRC).kind).toBe("ado");
    expect(() => boardFor({ kind: "github" } as never)).toThrow("no board adapter for 'github'");
  });
});

describe("selectRepos", () => {
  const a = { ...repoConfig(), id: "a", path: "C:/repos/a" };
  const b = { ...repoConfig(), id: "b", path: "C:/repos/b" };

  test("--repo picks one and is taken out of the arguments", () => {
    expect(selectRepos([a, b], ["x", "--repo", "b", "y"])).toEqual({ repos: [b], rest: ["x", "y"] });
  });

  test("--path finds the repo whose checkout holds the folder", () => {
    expect(selectRepos([a, b], ["--path", "C:/repos/b/src"]).repos).toEqual([b]);
  });

  test("neither covers every repo", () => {
    expect(selectRepos([a, b], []).repos).toEqual([a, b]);
  });

  test("both, a missing value, an unknown id or a foreign path is a config error", () => {
    for (const argv of [["--repo", "a", "--path", "C:/repos/a"], ["--repo"], ["--path"], ["--repo", "zz"], ["--path", "C:/elsewhere"]]) {
      expect(() => selectRepos([a, b], argv)).toThrow(ConfigError);
    }
  });
});

describe("cmdQueue", () => {
  const out = () => {
    const lines: string[] = [];
    return { lines, print: (s: string) => void lines.push(s) };
  };

  test("exit 0 with something eligible, and JSON with three lists of jobs", async () => {
    const o = out();
    const code = await cmdQueue([], { loadRepos: () => [REPO], boardFor: board([job("1", { title: "T" })]), print: o.print, warn: () => {} });
    expect(code).toBe(0);
    const doc = JSON.parse(o.lines.join("\n"));
    expect(Object.keys(doc)).toEqual(["eligible", "decisions", "toReview"]);
    expect(doc.eligible[0]).toMatchObject({ id: "1", repo: "r", title: "T", kind: "issue", type: "Bug", state: "Committed", tags: ["fusion"] });
  });

  test("exit 1 when the check ran and nothing is eligible, even with decisions waiting", async () => {
    const o = out();
    const code = await cmdQueue([], {
      loadRepos: () => [REPO],
      boardFor: board([job("1", { tags: ["needs-decision"] })]),
      print: o.print,
      warn: () => {},
    });
    expect(code).toBe(1);
    expect(JSON.parse(o.lines.join("\n")).decisions.length).toBe(1);
  });

  test("exit 2 when a board cannot be read or the config is broken, with nothing on stdout", async () => {
    const cases = [
      { loadRepos: () => [REPO], boardFor: board(new SourceError("HTTP 403")) },
      {
        loadRepos: () => {
          throw new ConfigError("bad");
        },
        boardFor: board([]),
      },
    ];
    for (const deps of cases) {
      const o = out();
      const warned: string[] = [];
      expect(await cmdQueue([], { ...deps, print: o.print, warn: (s) => void warned.push(s) })).toBe(2);
      expect(o.lines).toEqual([]);
      expect(warned[0]).toStartWith("queue check failed:");
    }
  });
});
