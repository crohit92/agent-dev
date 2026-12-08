// The Azure DevOps board, through `az rest`. Broken must never read as empty,
// a claim must never win a race it lost, and nothing about the board's types,
// states or tags is written in code: it all comes from the project file.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { AdoBoard, ADO_RESOURCE, wiqlNotReady, wiqlReady } from "../src/boards/ado.ts";
import { ClaimLost, SourceError } from "../src/boards/types.ts";
import { FakeRunner } from "./helpers/fake-runner.ts";
import { repoConfig, SRC } from "./helpers/repo.ts";

const REPO = repoConfig();

function item(id: number, type: string, state: string, tags = "", extra: Record<string, unknown> = {}, relations?: unknown[]) {
  return {
    id,
    rev: 7,
    fields: {
      "System.Id": id,
      "System.WorkItemType": type,
      "System.State": state,
      "System.Tags": tags,
      "System.Title": `Item ${id}`,
      "System.Description": "<p>repro</p>",
      ...extra,
    },
    ...(relations ? { relations } : {}),
  };
}

const BOARD = [
  item(1001, "Bug", "Committed", "fusion", { "Microsoft.VSTS.Common.BacklogPriority": 20.0 }),
  item(1002, "Bug", "New", "fusion"),
  item(1003, "Product Backlog Item", "Committed", "fusion; needs-decision"),
  item(1004, "Task", "To Do", "fusion"),
  item(1005, "Product Backlog Item", "Committed", "Fusion; mod-session", { "Microsoft.VSTS.Scheduling.TargetDate": "2027-01-15T00:00:00Z" }),
];

function fake(rows = BOARD) {
  return new FakeRunner()
    .json("/wiql?", { workItems: rows.map((r) => ({ id: r.id })) })
    .json("/workitems?ids=", { value: rows });
}

describe("queries", () => {
  test("ready: one clause per listed type and its ready state, scoped to the project, me and the board tag", () => {
    const q = wiqlReady(REPO, SRC);
    expect(q).toContain("[System.TeamProject] = @project");
    expect(q).toContain("[System.AssignedTo] = @Me");
    expect(q).toContain("[System.Tags] CONTAINS 'fusion'");
    expect(q).toContain("([System.WorkItemType] = 'Product Backlog Item' AND [System.State] = 'Committed')");
    expect(q).toContain("([System.WorkItemType] = 'Bug' AND [System.State] = 'Committed')");
    expect(q).not.toContain("Task");
  });

  test("assignee 'any' has no assignee clause", () => {
    const any = repoConfig();
    any.assignee = "any";
    expect(wiqlReady(any, SRC)).not.toContain("@Me");
  });

  test("a source with no tag reads the whole project", () => {
    expect(wiqlReady(REPO, { ...SRC, tag: undefined })).not.toContain("CONTAINS");
  });

  test("a quote in a tag, type or state is doubled, as WIQL escapes it", () => {
    expect(wiqlReady(REPO, { ...SRC, tag: "it's" })).toContain("CONTAINS 'it''s'");
  });

  test("not ready: the not_ready stage of each type that has one, and the ready tag", () => {
    const q = wiqlNotReady(REPO, SRC);
    expect(q).toContain("([System.WorkItemType] = 'Bug' AND [System.State] = 'New')");
    expect(q).toContain("[System.Tags] CONTAINS 'ready'");
    expect(q).toContain("[System.Tags] CONTAINS 'fusion'");
  });

  test("a repo with no types queries nothing", async () => {
    const empty = repoConfig();
    empty.types = [];
    const az = new FakeRunner();
    expect(await new AdoBoard(az.runner).fetchReady(empty, SRC)).toEqual([]);
    expect(az.calls).toEqual([]);
  });
});

describe("fetchReady", () => {
  test("posts the query through az rest, then reads the items", async () => {
    const az = fake();
    await new AdoBoard(az.runner).fetchReady(REPO, SRC);
    expect(az.calls[0]!.argv.slice(0, 2)).toEqual(["az", "rest"]);
    expect(az.arg(0, "--resource")).toBe(ADO_RESOURCE);
    expect(az.arg(0, "--method")).toBe("post");
    expect(az.arg(0, "--uri")).toBe("https://dev.azure.com/org/Proj/_apis/wit/wiql?api-version=7.1");
    expect((az.body(0) as { query: string }).query).toBe(wiqlReady(REPO, SRC));
    expect(az.arg(1, "--method")).toBe("get");
    expect(az.arg(1, "--uri")).toContain("ids=1001,1002,1003,1004,1005&");
  });

  test("only items in a listed type's ready stage come back, with every field mapped", async () => {
    const jobs = await new AdoBoard(fake().runner).fetchReady(REPO, SRC);
    expect(jobs.map((j) => j.id)).toEqual(["1001", "1003", "1005"]);
    expect(jobs[0]).toMatchObject({
      repo: "r",
      kind: "issue",
      type: "Bug",
      state: "Committed",
      title: "Item 1001",
      tags: ["fusion"],
      priority: "20",
      url: "https://dev.azure.com/org/Proj/_workitems/edit/1001",
      description: "<p>repro</p>",
      origin: SRC,
    });
    expect(jobs[1]!.tags).toEqual(["fusion", "needs-decision"]);
    expect(jobs[2]!.releaseDate).toBe("2027-01-15T00:00:00Z");
  });

  test("the priority and release date fields are requested, URL-quoted", async () => {
    const az = fake();
    await new AdoBoard(az.runner).fetchReady(repoConfig({ project: "" }), SRC);
    const uri = az.arg(1, "--uri");
    expect(uri).toContain(",Microsoft.VSTS.Common.BacklogPriority");
    expect(uri).toContain(",Microsoft.VSTS.Scheduling.TargetDate");
    const odd = repoConfig();
    odd.pick.priority_field = "A.B&x=1";
    const az2 = fake();
    await new AdoBoard(az2.runner).fetchReady(odd, SRC);
    expect(az2.arg(1, "--uri")).toContain(",A.B%26x%3D1,");
  });

  test("a stage that needs a tag, or its absence, filters on it", async () => {
    const repo = repoConfig();
    repo.types = [{ ...repo.types[1]!, ready: { state: "Committed", no_tag: "mod-session" } }];
    repo.types[0]!.name = "Product Backlog Item";
    const jobs = await new AdoBoard(fake().runner).fetchReady(repo, SRC);
    expect(jobs.map((j) => j.id)).toEqual(["1003"]); // 1005 carries mod-session, in another casing
  });

  test("a title is one clean line", async () => {
    const rows = [item(1, "Bug", "Committed")];
    rows[0]!.fields["System.Title"] = " Fix\n the \u200blogin ";
    expect((await new AdoBoard(fake(rows).runner).fetchReady(REPO, SRC))[0]!.title).toBe("Fix the login");
  });

  test("an item with no tags or no priority does not crash", async () => {
    const rows = [item(1, "Bug", "Committed")];
    delete (rows[0]!.fields as Record<string, unknown>)["System.Tags"];
    const [j] = await new AdoBoard(fake(rows).runner).fetchReady(REPO, SRC);
    expect([j!.tags, j!.priority]).toEqual([[], ""]);
  });

  test("more than 200 ids are read in pages of 200", async () => {
    const rows = Array.from({ length: 450 }, (_, i) => item(i + 1, "Bug", "Committed"));
    const az = new FakeRunner()
      .json("/wiql?", { workItems: rows.map((r) => ({ id: r.id })) })
      .on("/workitems?ids=", (argv) => {
        const uri = argv[argv.indexOf("--uri") + 1]!;
        const ids = /ids=([^&]+)/.exec(uri)![1]!.split(",").map(Number);
        return { stdout: JSON.stringify({ value: rows.filter((r) => ids.includes(r.id)) }) };
      });
    const jobs = await new AdoBoard(az.runner).fetchReady(REPO, SRC);
    expect(jobs.length).toBe(450);
    expect(az.calls.length).toBe(4);
  });

  test("an empty board is an empty list, with no second call", async () => {
    const az = new FakeRunner().json("/wiql?", { workItems: [] });
    expect(await new AdoBoard(az.runner).fetchReady(REPO, SRC)).toEqual([]);
    expect(az.calls.length).toBe(1);
  });

  test("a refused query is a SourceError carrying az's message", async () => {
    const az = new FakeRunner().fail("/wiql?", "ERROR: HTTP 403 Forbidden");
    await expect(new AdoBoard(az.runner).fetchReady(REPO, SRC)).rejects.toThrow(/403/);
    await expect(new AdoBoard(az.runner).fetchReady(REPO, SRC)).rejects.toBeInstanceOf(SourceError);
  });

  test("az not installed is a SourceError", async () => {
    const board = new AdoBoard(async () => {
      throw new (await import("../src/util/run.ts")).RunError("az is not on PATH");
    });
    await expect(board.fetchReady(REPO, SRC)).rejects.toThrow("az is not on PATH");
  });

  test("malformed answers are SourceErrors, never an empty list", async () => {
    for (const wiql of [{ workItems: [123] }, { workItems: [{ nope: 1 }] }, { workItems: "x" }, [1]]) {
      const az = new FakeRunner().json("/wiql?", wiql);
      await expect(new AdoBoard(az.runner).fetchReady(REPO, SRC)).rejects.toBeInstanceOf(SourceError);
    }
    for (const page of [[1], { value: "x" }, { value: [5] }]) {
      const az = new FakeRunner().json("/wiql?", { workItems: [{ id: 1 }] }).json("/workitems?ids=", page);
      await expect(new AdoBoard(az.runner).fetchReady(REPO, SRC)).rejects.toBeInstanceOf(SourceError);
    }
  });
});

const PRED = (id: number) => ({ rel: "System.LinkTypes.Dependency-Reverse", url: `https://dev.azure.com/org/_apis/wit/workItems/${id}` });
const SUCC = (id: number) => ({ rel: "System.LinkTypes.Dependency-Forward", url: `https://dev.azure.com/org/_apis/wit/workItems/${id}` });
const PARENT = (id: number) => ({ rel: "System.LinkTypes.Hierarchy-Reverse", url: `https://dev.azure.com/org/_apis/wit/workItems/${id}` });

describe("fetchNotReady", () => {
  test("reads items with their links, and maps predecessors and successors", async () => {
    const rows = [
      item(2001, "Product Backlog Item", "New", "fusion; ready", {}, [PRED(1500), SUCC(2002), SUCC(2003), PARENT(900)]),
      item(2002, "Bug", "New", "fusion; ready"),
      item(2003, "Bug", "Committed", "fusion; ready"), // not in not_ready: left out
    ];
    const az = new FakeRunner()
      .json("/wiql?", { workItems: rows.map((r) => ({ id: r.id })) })
      .json("/workitems?ids=", { value: rows });
    const jobs = await new AdoBoard(az.runner).fetchNotReady(REPO, SRC);
    expect((az.body(0) as { query: string }).query).toBe(wiqlNotReady(REPO, SRC));
    expect(az.arg(1, "--uri")).toContain("$expand=relations");
    expect(az.arg(1, "--uri")).not.toContain("fields=");
    expect(jobs.map((j) => j.id)).toEqual(["2001", "2002"]);
    expect(jobs[0]).toMatchObject({ predecessors: ["1500"], successors: ["2002", "2003"] });
    expect(jobs[1]).toMatchObject({ predecessors: [], successors: [] });
  });

  test("a project with no not_ready stage queries nothing", async () => {
    const repo = repoConfig();
    repo.types = repo.types.map(({ not_ready: _, ...t }) => t);
    const az = new FakeRunner();
    expect(await new AdoBoard(az.runner).fetchNotReady(repo, SRC)).toEqual([]);
    expect(az.calls).toEqual([]);
  });
});

describe("states", () => {
  test("reads type and state for each id, in pages, leaving out ids it cannot see", async () => {
    const az = new FakeRunner().json("/workitems?ids=", { value: [item(1, "Bug", "Done"), item(2, "Product Backlog Item", "Committed")] });
    const got = await new AdoBoard(az.runner).states(SRC, ["1", "2", "3"]);
    expect(az.arg(0, "--uri")).toContain("ids=1,2,3&fields=System.Id,System.WorkItemType,System.State&errorPolicy=omit");
    expect([...got.entries()]).toEqual([
      ["1", { type: "Bug", state: "Done" }],
      ["2", { type: "Product Backlog Item", state: "Committed" }],
    ]);
  });

  test("no ids, no call", async () => {
    const az = new FakeRunner();
    expect((await new AdoBoard(az.runner).states(SRC, [])).size).toBe(0);
    expect(az.calls).toEqual([]);
  });

  test("omitted ids come back as null rows and are skipped", async () => {
    const az = new FakeRunner().json("/workitems?ids=", { value: [null, item(2, "Bug", "Done")] });
    expect([...(await new AdoBoard(az.runner).states(SRC, ["1", "2"])).keys()]).toEqual(["2"]);
  });
});

/** A board with item 1001 in `state`, its fields as given; every patch answers with the item. */
function boardWith(state: string, tags = "fusion", type = "Bug", fields: Record<string, unknown> = {}) {
  return new FakeRunner()
    .json((a) => a.includes("get") && a.join(" ").includes("/workitems/1001?"), item(1001, type, state, tags, fields))
    .json((a) => a.includes("patch"), item(1001, type, "x"));
}
const patchCalls = (az: FakeRunner) => az.calls.map((c, i) => [c, i] as const).filter(([c]) => c.argv.includes("patch"));
const patches = (az: FakeRunner) => patchCalls(az).map(([, i]) => az.body(i));
const uris = (az: FakeRunner) => patchCalls(az).map(([, i]) => az.arg(i, "--uri"));
const plain = () => {
  const r = repoConfig();
  r.claim_command = [];
  r.close_command = [];
  return r;
};
const add = (name: string, value: unknown) => ({ op: "add", path: `/fields/${name}`, value });

describe("claim", () => {
  test("moves a ready item to its type's claimed state, testing the rev, and fills the empty required fields in the same patch", async () => {
    const az = boardWith("Committed", "fusion", "Bug", { "Microsoft.VSTS.Scheduling.Effort": 5, "Microsoft.VSTS.Common.ValueArea": "" });
    const token = await new AdoBoard(az.runner).claim(plain(), SRC, "1001");
    expect(patches(az)).toEqual([
      [
        { op: "test", path: "/rev", value: 7 },
        { op: "replace", path: "/fields/System.State", value: "In Progress" },
        // Effort 5 is a person's estimate: kept. ValueArea is empty: filled.
        add("Custom.CountryPicklist", "All Countries"),
        add("Custom.LOBPicklist", "Lifestyle-All Connected Living Products"),
        add("Custom.BugIdentified", "1. Before project implementation"),
        add("Microsoft.VSTS.Common.ValueArea", "Business"),
      ],
    ]);
    expect(az.calls[patchCalls(az)[0]![1]]!.argv).toContain("Content-Type=application/json-patch+json");
    expect(token).toEqual({ itemId: 1001, previousState: "Committed", previousTags: ["fusion"], how: "state" });
  });

  test("each type fills its own fields: a PBI fills Priority and no BugIdentified", async () => {
    const az = boardWith("Committed", "fusion", "Product Backlog Item");
    await new AdoBoard(az.runner).claim(plain(), SRC, "1001");
    const names = (patches(az)[0] as Array<{ path: string }>).slice(2).map((o: { path: string }) => o.path.slice(8));
    expect(names).toEqual(["Microsoft.VSTS.Scheduling.Effort", "Custom.CountryPicklist", "Custom.LOBPicklist", "Microsoft.VSTS.Common.ValueArea", "Microsoft.VSTS.Common.Priority"]);
  });

  test("a stage with tags changes the tags in the same patch", async () => {
    const repo = plain();
    repo.types[1]!.claimed = { state: "Committed", tag: "agent-dev", no_tag: "fusion" };
    const az = boardWith("Committed", "fusion; other");
    await new AdoBoard(az.runner).claim(repo, SRC, "1001");
    expect(patches(az)[0]).toContainEqual({ op: "replace", path: "/fields/System.Tags", value: "other; agent-dev" });
  });

  test("an item no longer ready, or of a type not listed, is ClaimLost before any write", async () => {
    for (const [state, type] of [["In Progress", "Bug"], ["To Do", "Task"]] as const) {
      const az = boardWith(state, "fusion", type);
      await expect(new AdoBoard(az.runner).claim(plain(), SRC, "1001")).rejects.toBeInstanceOf(ClaimLost);
      expect(patches(az)).toEqual([]);
    }
  });

  test("a rev that moved is ClaimLost", async () => {
    const lost = boardWith("Committed").fail((a) => a.includes("patch"), "ERROR: HTTP 412 Precondition Failed: the rev test op failed");
    await expect(new AdoBoard(lost.runner).claim(plain(), SRC, "1001")).rejects.toBeInstanceOf(ClaimLost);
  });

  test("any other failure: read the item back; claimed by someone else is ClaimLost, still ready is a SourceError", async () => {
    let reads = 0;
    const raced = new FakeRunner()
      .on((a) => a.includes("get"), () => ({ stdout: JSON.stringify(item(1001, "Bug", reads++ === 0 ? "Committed" : "In Progress")) }))
      .fail((a) => a.includes("patch"), "HTTP 400 TF401320: rule error");
    await expect(new AdoBoard(raced.runner).claim(plain(), SRC, "1001")).rejects.toBeInstanceOf(ClaimLost);
    for (const stderr of ["HTTP 403 Forbidden", "HTTP 400 TF401320: The field Effort is required"]) {
      const bad = boardWith("Committed").fail((a) => a.includes("patch"), stderr);
      const err = await new AdoBoard(bad.runner).claim(plain(), SRC, "1001").catch((e) => e);
      expect(err).toBeInstanceOf(SourceError);
      expect(err).not.toBeInstanceOf(ClaimLost);
      expect(err.message).toContain(stderr.slice(9));
    }
  });

  test("a claim command, when a project still names one, runs from the checkout in place of the patch", async () => {
    const repo = plain();
    repo.claim_command = ["bun", "scripts/claim.ts", "{id}"];
    const az = boardWith("Committed").on("claim.ts", { stdout: "claimed" });
    const token = await new AdoBoard(az.runner).claim(repo, SRC, "1001");
    const call = az.calls.find((c) => c.argv.join(" ").includes("claim.ts"))!;
    expect(call.argv).toEqual(["bun", "scripts/claim.ts", "1001"]);
    expect(call.opts.cwd).toBe("C:/repos/r");
    expect(patches(az)).toEqual([]);
    expect(token.how).toBe("command");
  });

  test("claim command exit 3 is ClaimLost; another failure is a SourceError with its output", async () => {
    const repo = plain();
    repo.claim_command = ["bun", "scripts/claim.ts", "{id}"];
    const lost = boardWith("Committed").fail("claim.ts", "taken", 3);
    await expect(new AdoBoard(lost.runner).claim(repo, SRC, "1001")).rejects.toBeInstanceOf(ClaimLost);
    const bad = boardWith("Committed").fail("claim.ts", "AI_Usage is required", 1);
    const err = await new AdoBoard(bad.runner).claim(repo, SRC, "1001").catch((e) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect(err.message).toContain("AI_Usage is required");
  });
});

const MERGED = { pr: 20, merged: true, devLines: 120, testLines: 0 };

describe("close", () => {
  test("a merged PR: checks the change with ADO first, then moves to Done with every AI field, as close.py did", async () => {
    const az = boardWith("In Progress", "fusion", "Product Backlog Item");
    await new AdoBoard(az.runner).close(plain(), SRC, "1001", MERGED);
    expect(uris(az)).toEqual([
      "https://dev.azure.com/org/Proj/_apis/wit/workitems/1001?validateOnly=true&api-version=7.1",
      "https://dev.azure.com/org/Proj/_apis/wit/workitems/1001?api-version=7.1",
    ]);
    const [check, real] = patches(az);
    expect(check).toEqual(real);
    expect(real).toEqual([
      { op: "test", path: "/rev", value: 7 },
      { op: "replace", path: "/fields/System.State", value: "Done" },
      add("Custom.AI_Usage", "Yes"),
      add("Custom.AI_Used_Developer", "Yes"),
      add("Custom.AI_Used_Manual_QA", "No"),
      add("Custom.AI_Coding_Assistant_Dev", "Claude"),
      add("Custom.AI_Lines_Generated_Dev", 120),
      add("Custom.AI_Lines_Committed_Dev", 120),
      add("Custom.AI_Lines_Developed_Dev", 120),
      add("Custom.AI_Additional_Comments_Dev", "Lines added by PR #20; generated = committed = developed by convention."),
      add("Custom.AI_Used_QA_Automation", "No"),
    ]);
  });

  test("test lines add the QA-automation fields; a Bug also sets its root cause", async () => {
    const az = boardWith("In Progress", "fusion", "Bug");
    await new AdoBoard(az.runner).close(plain(), SRC, "1001", { ...MERGED, testLines: 30 });
    const ops = patches(az)[1]!;
    expect(ops).toContainEqual(add("Custom.AI_Used_QA_Automation", "Yes"));
    expect(ops).not.toContainEqual(add("Custom.AI_Used_QA_Automation", "No"));
    expect(ops).toContainEqual(add("Custom.AI_Coding_Assistant_Used_QA_Automation", "Claude"));
    for (const f of ["Generated", "Committed", "Devloped"]) expect(ops).toContainEqual(add(`Custom.AI_Lines_${f}_QA_Automation`, 30));
    expect(ops).toContainEqual(add("Custom.RootCauseCategory", "Code"));
  });

  test("the decision tag comes off in the same patch", async () => {
    const az = boardWith("In Progress", "fusion; Needs-Decision; mod-core", "Bug");
    await new AdoBoard(az.runner).close(plain(), SRC, "1001", MERGED);
    expect(patches(az)[1]).toContainEqual({ op: "replace", path: "/fields/System.Tags", value: "fusion; mod-core" });
  });

  test("a PR closed unmerged moves the item to Removed, with no AI field", async () => {
    const az = boardWith("In Progress");
    await new AdoBoard(az.runner).close(plain(), SRC, "1001", { pr: 20, merged: false, devLines: 0, testLines: 0 });
    expect(patches(az)[1]).toEqual([
      { op: "test", path: "/rev", value: 7 },
      { op: "replace", path: "/fields/System.State", value: "Removed" },
    ]);
  });

  test("unmerged with no removed stage, or no PR at all (an item done without one), goes to done", async () => {
    const repo = plain();
    delete repo.types[1]!.removed;
    const az = boardWith("In Progress");
    await new AdoBoard(az.runner).close(repo, SRC, "1001", { pr: 20, merged: false, devLines: 0, testLines: 0 });
    expect(patches(az)[1]).toContainEqual({ op: "replace", path: "/fields/System.State", value: "Done" });
    const none = boardWith("In Progress", "fusion", "Product Backlog Item");
    await new AdoBoard(none.runner).close(plain(), SRC, "1001", { pr: null, merged: false, devLines: 0, testLines: 0 });
    expect(patches(none)[1]).toContainEqual(add("Custom.AI_Additional_Comments_Dev", "Lines added by PR #; generated = committed = developed by convention."));
  });

  test("an item already in its done or removed state is left alone: a retried sweep writes nothing", async () => {
    for (const state of ["Done", "Removed"]) {
      const az = boardWith(state);
      await new AdoBoard(az.runner).close(plain(), SRC, "1001", MERGED);
      expect(patches(az)).toEqual([]);
    }
  });

  test("a change ADO refuses on the check writes nothing and names the reason", async () => {
    const az = boardWith("In Progress").fail((a) => a.join(" ").includes("validateOnly=true"), "TF401320: The field AI_Usage is required");
    await expect(new AdoBoard(az.runner).close(plain(), SRC, "1001", MERGED)).rejects.toThrow("AI_Usage is required");
    expect(uris(az).length).toBe(1);
  });

  test("a write whose answer was lost is read back: already done is success, otherwise the error stands", async () => {
    let reads = 0;
    const landed = new FakeRunner()
      .on((a) => a.includes("get"), () => ({ stdout: JSON.stringify(item(1001, "Bug", reads++ === 0 ? "In Progress" : "Done")) }))
      .on((a) => a.includes("patch") && a.join(" ").includes("validateOnly"), { stdout: "{}" })
      .fail((a) => a.includes("patch") && !a.join(" ").includes("validateOnly"), "timed out");
    await new AdoBoard(landed.runner).close(plain(), SRC, "1001", MERGED);
    const failed = boardWith("In Progress").on((a) => a.includes("patch") && a.join(" ").includes("validateOnly"), { stdout: "{}" }).fail((a) => a.includes("patch") && !a.join(" ").includes("validateOnly"), "HTTP 500");
    await expect(new AdoBoard(failed.runner).close(plain(), SRC, "1001", MERGED)).rejects.toThrow("HTTP 500");
  });

  test("a close command, when a project still names one, runs with the item and its PR, and only when not yet done", async () => {
    const repo = plain();
    repo.close_command = ["bun", "scripts/close.ts", "{id}", "{pr}"];
    const az = boardWith("In Progress").on("close.ts", { stdout: "" });
    await new AdoBoard(az.runner).close(repo, SRC, "1001", MERGED);
    expect(az.calls.find((c) => c.argv.join(" ").includes("close.ts"))!.argv).toEqual(["bun", "scripts/close.ts", "1001", "20"]);
    expect(patches(az)).toEqual([]);
    const done = boardWith("Done").on("close.ts", { stdout: "" });
    await new AdoBoard(done.runner).close(repo, SRC, "1001", MERGED);
    expect(done.calls.some((c) => c.argv.join(" ").includes("close.ts"))).toBe(false);
    await expect(new AdoBoard(boardWith("In Progress").runner).close(repo, SRC, "1001", { ...MERGED, pr: null })).rejects.toThrow(/item 1001: close_command needs a PR/);
  });
});

describe("hand back, promote, restore", () => {
  test("handBack restores the state and tags the claim found", async () => {
    const az = boardWith("In Progress", "fusion; agent-dev");
    await new AdoBoard(az.runner).handBack(plain(), SRC, { itemId: 1001, previousState: "Committed", previousTags: ["fusion"], how: "state" });
    expect(patches(az)[0]).toEqual([
      { op: "test", path: "/rev", value: 7 },
      { op: "replace", path: "/fields/System.State", value: "Committed" },
      { op: "replace", path: "/fields/System.Tags", value: "fusion" },
    ]);
  });

  test("promote moves a not-ready item to ready; anywhere else is ClaimLost", async () => {
    const az = boardWith("New", "fusion; ready");
    await new AdoBoard(az.runner).promote(plain(), SRC, "1001");
    expect(patches(az)[0]).toContainEqual({ op: "replace", path: "/fields/System.State", value: "Committed" });
    const moved = boardWith("Committed", "fusion; ready");
    await expect(new AdoBoard(moved.runner).promote(plain(), SRC, "1001")).rejects.toBeInstanceOf(ClaimLost);
  });

  test("restoreReady moves the item back to its type's ready state", async () => {
    const az = boardWith("In Progress");
    await new AdoBoard(az.runner).restoreReady(plain(), SRC, "1001");
    expect(patches(az)[0]).toContainEqual({ op: "replace", path: "/fields/System.State", value: "Committed" });
  });
});

describe("tags and comments", () => {
  test("tag adds once, in any casing; untag removes in any casing", async () => {
    const az = boardWith("Committed", "fusion; Needs-Decision");
    const board = new AdoBoard(az.runner);
    await board.tag(SRC, "1001", "needs-decision");
    expect(patches(az)).toEqual([]);
    await board.untag(SRC, "1001", "needs-decision");
    expect(patches(az)[0]).toEqual([{ op: "replace", path: "/fields/System.Tags", value: "fusion" }]);
    await board.tag(SRC, "1001", "blocked");
    expect(patches(az)[1]).toEqual([{ op: "replace", path: "/fields/System.Tags", value: "fusion; Needs-Decision; blocked" }]);
  });

  test("a comment posts its text", async () => {
    const az = new FakeRunner().json("/comments?", {});
    await new AdoBoard(az.runner).comment(SRC, "1001", "which key?");
    expect(az.arg(0, "--uri")).toBe("https://dev.azure.com/org/Proj/_apis/wit/workItems/1001/comments?api-version=7.1-preview.4");
    expect(az.body(0)).toEqual({ text: "which key?" });
  });

  test("a long comment goes through a file, since a long command line fails on Windows", async () => {
    let sent = "";
    let file = "";
    const az = new FakeRunner().on("/comments?", (argv) => {
      const body = argv[argv.indexOf("--body") + 1]!;
      file = body.slice(1);
      sent = readFileSync(file, "utf8");
      return { stdout: "{}" };
    });
    const text = "x".repeat(5000);
    await new AdoBoard(az.runner).comment(SRC, "1001", text);
    expect(az.arg(0, "--body").startsWith("@")).toBe(true);
    expect(JSON.parse(sent)).toEqual({ text });
    expect(existsSync(file)).toBe(false); // removed after
  });

  test("itemRef is AB#id", () => {
    expect(new AdoBoard(new FakeRunner().runner).itemRef("1001")).toBe("AB#1001");
  });
});

describe("checkMoves", () => {
  test("asks ADO to check a claim and a close on the item without writing anything", async () => {
    const az = boardWith("Committed", "fusion", "Product Backlog Item");
    expect(await new AdoBoard(az.runner).checkMoves(plain(), SRC, "1001")).toEqual({ type: "Product Backlog Item", claim: null, close: null });
    expect(uris(az).every((u) => u.includes("validateOnly=true"))).toBe(true);
    const [claim, close] = patches(az);
    expect(claim).toContainEqual({ op: "replace", path: "/fields/System.State", value: "In Progress" });
    expect(claim).toContainEqual(add("Microsoft.VSTS.Common.Priority", "2"));
    expect(close).toContainEqual({ op: "replace", path: "/fields/System.State", value: "Done" });
    expect(close).toContainEqual(add("Custom.AI_Lines_Generated_QA_Automation", 1)); // checked with test lines, so every field is tried
  });

  test("a refusal comes back as ADO's own message, for each move on its own", async () => {
    let n = 0;
    const az = boardWith("Committed").on((a) => a.includes("patch"), () => (n++ === 0 ? { code: 1, stderr: "ERROR: TF401320: Rule Error for field Effort. Error code: Required" } : { stdout: "{}" }));
    expect(await new AdoBoard(az.runner).checkMoves(plain(), SRC, "1001")).toEqual({ type: "Bug", claim: "ERROR: TF401320: Rule Error for field Effort. Error code: Required", close: null });
  });

  test("an item of a type the project does not list cannot be checked", async () => {
    await expect(new AdoBoard(boardWith("To Do", "fusion", "Task").runner).checkMoves(plain(), SRC, "1001")).rejects.toThrow("does not list");
  });
});
