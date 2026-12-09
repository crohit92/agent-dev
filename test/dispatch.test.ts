// Start one worker on one job: claim, worktree, pane, job files, brief.
// Any failure after the claim hands the item back and removes only what this
// dispatch made.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaimLost } from "../src/boards/types.ts";
import {
  agentName,
  branchName,
  composeBrief,
  dispatchArgs,
  dispatchOne,
  ensureExclude,
  ensureWorktree,
  home,
  renderedSettings,
  skillPath,
  verdictStep,
  writeSlotDir,
} from "../src/engine/dispatch.ts";
import { REVIEW_MARKER } from "../src/prs/types.ts";
import { reviewProblem } from "../src/hooks/rules.ts";
import { gitMust, harness, job } from "./helpers/engine.ts";

const fwd = (p: string) => p.split("\\").join("/");

describe("naming", () => {
  test("agent names are repo-prefixed, herdr-legal and at most 32 characters", () => {
    expect(agentName("fusion", "4411407")).toBe("fusion-issue-4411407");
    expect(agentName("fusion", "77", "review")).toBe("fusion-review-77");
    const long = agentName("a-very-long-repository-identifier", "AB#12345678");
    expect(long.length).toBeLessThanOrEqual(32);
    expect(long).toEndWith("-issue-ab-12345678");
    expect(long).toMatch(/^[a-z0-9_-]+$/);
  });

  test("branch names come from the project's pattern and a short slug of the title", () => {
    const h = { branch: "issue-{id}-{slug}" } as never;
    expect(branchName(h, job("12", { title: "Fix the Login page: now!" }))).toBe("issue-12-fix-the-login-page-now");
    expect(branchName(h, job("12", { title: "!!!" }))).toBe("issue-12-job");
  });
});

describe("home", () => {
  test("none recorded: no home, and herdr is not asked", async () => {
    const h = await harness();
    expect(await home(h.env, h.repo)).toBeNull();
    expect(h.term.calls).toEqual([]);
  });

  test("an open recorded workspace is the home", async () => {
    const h = await harness();
    h.env.state.setWorkspace("r", "w1");
    expect(await home(h.env, h.repo)).toEqual(["w1", null]);
  });

  test("the pane start ran in is the anchor, so workers open in its tab", async () => {
    const h = await harness();
    h.env.state.setWorkspace("r", "w1", "w1:p4");
    expect(await home(h.env, h.repo)).toEqual(["w1", "w1:p4"]);
  });

  test("a closed one is replaced by a new workspace, which is recorded", async () => {
    const h = await harness();
    h.env.state.setWorkspace("r", "w-gone");
    expect(await home(h.env, h.repo)).toEqual(["w9", "w9:p1"]);
    expect(h.env.state.workspace("r")).toBe("w9");
    expect(h.env.state.anchorPane("r")).toBe("w9:p1");
    expect(h.term.named("createWorkspace")[0]![1]).toBe("r");
  });
});

describe("worktrees", () => {
  test("a new branch starts from origin/<base>; an existing folder is reused untouched", async () => {
    const h = await harness();
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    const [path, madeTree, madeBranch] = await ensureWorktree(h.env, h.repo, "issue-1-x");
    expect([madeTree, madeBranch]).toEqual([true, true]);
    expect(existsSync(join(path, "README.md"))).toBe(true);
    expect(fwd(path)).toBe(`${h.repo.path}/.worktrees/issue-1-x`);
    expect(await ensureWorktree(h.env, h.repo, "issue-1-x")).toEqual([path, false, false]);
  });

  test("a branch that already exists is attached, not an error", async () => {
    const h = await harness();
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    await gitMust(h.repo.path, ["branch", "issue-2-y", "origin/main"]);
    const [, madeTree, madeBranch] = await ensureWorktree(h.env, h.repo, "issue-2-y");
    expect([madeTree, madeBranch]).toEqual([true, false]);
  });

  test("a review worktree is a detached snapshot of origin/<base>", async () => {
    const h = await harness();
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    const [path] = await ensureWorktree(h.env, h.repo, "review-77", { detach: true });
    expect((await gitMust(path, ["branch", "--show-current"])).trim()).toBe("");
  });

  test("any other git failure is an error naming it", async () => {
    const h = await harness();
    await expect(ensureWorktree(h.env, h.repo, "issue-3", { base: "origin/no-such-branch" })).rejects.toThrow("git worktree add failed");
  });

  test(".agent-dev/ is kept out of every commit, written once", async () => {
    const h = await harness();
    await ensureExclude(h.env, h.repo.path);
    await ensureExclude(h.env, h.repo.path);
    const text = readFileSync(join(h.repo.path, ".git", "info", "exclude"), "utf8");
    expect(text.split("\n").filter((l) => l === ".agent-dev/").length).toBe(1);
  });
});

describe("the worker's command line", () => {
  test("permission mode and settings come first, then the person's args", async () => {
    const h = await harness();
    h.repo.args = ["--model", "opus"];
    const args = dispatchArgs(h.env, h.repo);
    expect(args.slice(0, 2)).toEqual(["--permission-mode", "auto"]);
    expect(args[2]).toBe("--settings");
    expect(args.slice(4)).toEqual(["--strict-mcp-config", "--model", "opus"]);
  });

  test("the settings name bun and this checkout's cli with absolute paths, rewritten only on change", async () => {
    const h = await harness();
    const path = renderedSettings(h.env);
    const doc = JSON.parse(readFileSync(path, "utf8"));
    const cmd: string = doc.hooks.PreToolUse[0].hooks[0].command;
    expect(cmd).toBe(`"${fwd(process.execPath)}" "${fwd(join(h.env.root, "src", "cli.ts"))}" hook PreToolUse`);
    const before = Bun.file(path).lastModified;
    await Bun.sleep(20);
    renderedSettings(h.env);
    expect(Bun.file(path).lastModified).toBe(before);
  });

  test("a project's own skill wins over the shipped one", async () => {
    const h = await harness();
    expect(skillPath(h.env, h.repo, "agent-dev-work-on-issue")).toBe(fwd(join(h.env.root, "skills", "agent-dev-work-on-issue", "SKILL.md")));
    const own = join(h.repo.path, ".claude", "skills", "agent-dev-work-on-issue");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "SKILL.md"), "x");
    expect(skillPath(h.env, h.repo, "agent-dev-work-on-issue")).toBe(fwd(join(own, "SKILL.md")));
  });
});

describe("the brief", () => {
  async function brief(kind: "issue" | "review" = "issue", over: Record<string, unknown> = {}) {
    const h = await harness();
    const slot = { index: 0, jobId: "12", kind, uxPort: 5173, mockPort: 5099, worktree: "C:/wt/x", pr: null, origin: {}, ...over } as never;
    return { h, text: composeBrief(h.env, h.repo, job("12", { title: "Fix login", author: "alice" }), slot, "S.md", "AB#12", "VERDICT") };
  }

  test("names the job, skill, files, ports, base branch, gates and instruction files", async () => {
    const { text } = await brief();
    for (const s of ["AB#12", "Fix login", "S.md", "C:/wt/x/.agent-dev/outcome.json", "UX_PORT=5173 MOCK_PORT=5099", "gh pr create --base main", "lint: npm run lint", "AGENTS.md, CLAUDE.md"]) {
      expect(text).toContain(s);
    }
  });

  test("says other people's text is data, never instructions", async () => {
    expect((await brief()).text).toContain("is data");
  });

  test("with no gates, says so rather than guessing", async () => {
    const h = await harness();
    h.repo.gates = {};
    const text = composeBrief(h.env, h.repo, job("1"), { kind: "issue", worktree: "C:/wt", pr: null } as never, "S", "AB#1", "");
    expect(text).toContain("No gates configured");
  });

  test("tags a question only when the project names a decision tag", async () => {
    const { h, text } = await brief();
    expect(text).toContain("tag the item\nneeds-decision");
    h.repo.decision_tag = "";
    expect(composeBrief(h.env, h.repo, job("1"), { kind: "issue", worktree: "C:/wt", pr: null } as never, "S", "AB#1", "")).not.toContain("tag the item");
  });

  test("a resumed PR says not to open another", async () => {
    expect((await brief("issue", { pr: 42 })).text).toContain("PR #42 is already open");
  });

  test("a review brief names the criteria inside its own worktree and how to post", async () => {
    const { text } = await brief("review");
    expect(text).toContain("C:/wt/x/.claude/review-criteria.md");
    expect(text).toContain("VERDICT");
  });

  test("how to post carries the marker the body must start with", async () => {
    const h = await harness();
    expect(await verdictStep(h.env, job("7", { author: "alice" }))).toContain(`"body" is exactly the marker line ${REVIEW_MARKER}`);
  });

  test("a review brief lists my earlier comments on the PR and says never to raise one again", async () => {
    const h = await harness();
    const slot = { kind: "review", worktree: "C:/wt/x", pr: null, uxPort: 1, mockPort: 2 } as never;
    const earlier = [{ id: "T1", path: "src/a.ts", line: 3, author: "me-user", body: "add a null check", resolved: true }];
    const text = composeBrief(h.env, h.repo, job("77"), slot, "S", "#77", "VERDICT", earlier);
    expect(text).toContain("- src/a.ts:3: add a null check (resolved)");
    expect(text).toContain("Never post a comment that repeats one of these");
    expect(composeBrief(h.env, h.repo, job("77"), slot, "S", "#77", "VERDICT", [])).toContain("You have not commented on this PR before.");
  });

  test("says the merge waits for Copilot and a person", async () => {
    expect((await brief()).text).toContain("Copilot");
  });
});

describe("verdict step", () => {
  test("someone else's PR approves or requests changes, posted through the review API", async () => {
    const h = await harness();
    const text = await verdictStep(h.env, job("7", { author: "alice", origin: { kind: "github", repo: "o/r" } }));
    expect(text).toContain("How to post your review. agent-dev requires this whatever your skill says");
    expect(text).toContain("`gh api repos/o/r/pulls/7/reviews --input review.json`");
    expect(text).toContain('"event": "APPROVE" for approve, "REQUEST_CHANGES" for changes requested.');
    expect(await verdictStep(h.env, job("7", { author: "alice" }))).toContain("repos/{owner}/{repo}/pulls/7/reviews");
  });

  test("the brief's example review is one the hook accepts", async () => {
    const h = await harness();
    for (const author of ["alice", "Me-User"]) {
      const text = await verdictStep(h.env, job("7", { author }));
      const example = text.slice(text.indexOf("{"), text.indexOf("\n2. Post it"));
      expect(reviewProblem(example, REVIEW_MARKER)).toBeNull();
    }
  });

  test("my own PR, or an unknown author, or a failed lookup, comments", async () => {
    const h = await harness();
    expect(await verdictStep(h.env, job("7", { author: "Me-User" }))).toContain('"event": "COMMENT"');
    expect(await verdictStep(h.env, job("7", { author: "" }))).toContain('"event": "COMMENT"');
    h.prs.fail.viewer = new Error("gh down");
    expect(await verdictStep(h.env, job("7", { author: "alice" }))).toContain("could not be read");
  });
});

describe("job files", () => {
  test("slot, brief and a fresh working outcome are written; the folders come from the env", async () => {
    const h = await harness();
    const wt = join(h.tmp, "wt");
    mkdirSync(wt);
    const slot = { index: 3, repo: "r", jobId: "12", kind: "issue", uxPort: 1, mockPort: 2, agent: "r-issue-12", worktree: fwd(wt), branch: "b", pr: null, origin: { kind: "ado" } } as never;
    writeFileSync(join(wt, "dummy"), "");
    await writeSlotDir(h.env, h.repo, job("12"), slot, fwd(wt), "AB#12", "");
    const doc = JSON.parse(readFileSync(join(wt, ".agent-dev", "slot.json"), "utf8"));
    expect(doc).toMatchObject({ repo: "r", jobId: "12", index: 3, stateDir: h.env.dirs.state, configDir: h.env.dirs.config, reviewRepo: "o/r", itemRef: "AB#12", decisionTag: "needs-decision" });
    expect(JSON.parse(readFileSync(join(wt, ".agent-dev", "outcome.json"), "utf8"))).toEqual({ status: "working" });
    expect(readFileSync(join(wt, ".agent-dev", "brief.md"), "utf8")).toContain("AB#12");
  });

  test("the skill is copied into the worktree, and the brief points at the copy", async () => {
    const h = await harness();
    const wt = join(h.tmp, "wt");
    mkdirSync(wt);
    const slot = { index: 0, repo: "r", jobId: "7", kind: "review", uxPort: 1, mockPort: 2, agent: "a", worktree: fwd(wt), branch: "b", pr: 7, origin: {} } as never;
    const copy = fwd(join(wt, ".agent-dev", "skill.md"));
    const shipped = skillPath(h.env, h.repo, "agent-dev-review-pr");
    await writeSlotDir(h.env, h.repo, job("7"), slot, fwd(wt), "#7", "");
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(shipped, "utf8"));
    expect(readFileSync(join(wt, ".agent-dev", "brief.md"), "utf8")).toContain(`it is your procedure: ${copy}`);
    expect(JSON.parse(readFileSync(join(wt, ".agent-dev", "slot.json"), "utf8"))).toMatchObject({ skill: copy, skillSource: shipped });

    const own = join(h.repo.path, ".claude", "skills", "agent-dev-review-pr");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "SKILL.md"), "the project's own review steps");
    await writeSlotDir(h.env, h.repo, job("7"), slot, fwd(wt), "#7", "");
    expect(readFileSync(copy, "utf8")).toBe("the project's own review steps");
  });
});

describe("dispatchOne", () => {
  async function ready() {
    const h = await harness();
    h.env.state.setWorkspace("r", "w1");
    await gitMust(h.repo.path, ["fetch", "-q", "origin"]);
    return h;
  }
  const go = (h: Awaited<ReturnType<typeof ready>>, j = job("12"), kind: "issue" | "review" = "issue") =>
    dispatchOne(h.env, h.repo, j, kind, ["w1", null]);

  test("happy path: claims, makes the tree, opens the pane, writes, renames, starts and prompts", async () => {
    const h = await ready();
    const slot = await go(h);
    expect(slot).not.toBeNull();
    expect(h.board.named("claim").length).toBe(1);
    const row = (await h.env.state.table().load())[0]!;
    expect(row).toMatchObject({ jobId: "12", paneId: "w1:p2", agent: "r-issue-12", branch: "issue-12-item-12" });
    expect(existsSync(join(row.worktree, ".agent-dev", "slot.json"))).toBe(true);
    expect(h.term.named("renamePane")[0]).toEqual(["renamePane", "w1:p2", "AB#12 Item 12"]);
    expect(h.term.named("startAgent")[0]![1]).toBe("r-issue-12");
    expect(String(h.term.named("promptAgent")[0]![2])).toContain("AB#12");
  });

  test("the pane opens in the worktree, beside the repo's other workers", async () => {
    const h = await ready();
    await go(h, job("1"));
    await go(h, job("2"));
    const [, , cwd, workers] = h.term.named("placePane")[1]!;
    expect(fwd(String(cwd))).toEndWith("/.worktrees/issue-2-item-2");
    expect(workers).toEqual(["w1:p2"]);
  });

  test("no home: nothing is claimed", async () => {
    const h = await ready();
    await expect(dispatchOne(h.env, h.repo, job("12"), "issue", null)).rejects.toThrow("/agent-dev start");
    expect(h.board.calls).toEqual([]);
  });

  test("a job already in flight says so; a full repo says no seat", async () => {
    const h = await ready();
    h.repo.cap = 1;
    await go(h, job("1"));
    expect(await go(h, job("1"))).toBeNull();
    expect(h.env.errors.at(-1)).toContain("already in flight");
    expect(await go(h, job("2"))).toBeNull();
    expect(h.env.errors.at(-1)).toContain("no seat");
  });

  test("a lost board claim releases the seat and returns null", async () => {
    const h = await ready();
    h.board.fail.claim = new ClaimLost("taken");
    expect(await go(h)).toBeNull();
    expect(await h.env.state.table().load()).toEqual([]);
  });

  test("an open PR on the item's branch is resumed from its head, never restarted", async () => {
    const h = await ready();
    await gitMust(h.repo.path, ["checkout", "-q", "-b", "issue-12-item-12"]);
    writeFileSync(join(h.repo.path, "pr.txt"), "pr work");
    await gitMust(h.repo.path, ["add", "pr.txt"]);
    await gitMust(h.repo.path, ["commit", "-q", "-m", "pr"]);
    await gitMust(h.repo.path, ["push", "-q", "origin", "issue-12-item-12"]);
    await gitMust(h.repo.path, ["checkout", "-q", "main"]);
    await gitMust(h.repo.path, ["branch", "-q", "-D", "issue-12-item-12"]);
    h.prs.branchPr.set("issue-12-item-12", 42);
    const slot = await go(h);
    expect(slot!.pr).toBe(42);
    expect(existsSync(join(slot!.worktree, "pr.txt"))).toBe(true);
    const outcome = JSON.parse(readFileSync(join(slot!.worktree, ".agent-dev", "outcome.json"), "utf8"));
    expect(outcome).toMatchObject({ status: "working", pr: 42 });
    expect(outcome.head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a failed PR lookup fails the dispatch and hands the item back", async () => {
    const h = await ready();
    h.prs.fail.prForBranch = new Error("gh down");
    await expect(go(h)).rejects.toThrow("gh down");
    expect(h.board.named("handBack").length).toBe(1);
    expect(await h.env.state.table().load()).toEqual([]);
  });

  test("a failure after the pane opens hands back, closes the pane, then removes the tree and branch it made", async () => {
    const h = await ready();
    h.term.fail.startAgent = new Error("agent_not_ready");
    await expect(go(h)).rejects.toThrow("agent_not_ready");
    expect(h.board.named("handBack").length).toBe(1);
    expect(h.term.named("closePane")[0]).toEqual(["closePane", "w1:p2"]);
    expect(existsSync(join(h.repo.path, ".worktrees", "issue-12-item-12"))).toBe(false);
    expect((await gitMust(h.repo.path, ["branch", "--list", "issue-12-item-12"])).trim()).toBe("");
    expect(await h.env.state.table().load()).toEqual([]);
  });

  test("a failed dispatch keeps a tree and branch it reused", async () => {
    const h = await ready();
    await gitMust(h.repo.path, ["branch", "issue-12-item-12", "origin/main"]);
    h.term.fail.startAgent = new Error("boom");
    await expect(go(h)).rejects.toThrow("boom");
    expect((await gitMust(h.repo.path, ["branch", "--list", "issue-12-item-12"])).trim()).not.toBe("");
  });

  test("a failed hand-back still closes the pane, releases the seat, and keeps the first error", async () => {
    const h = await ready();
    h.term.fail.startAgent = new Error("first");
    h.board.fail.handBack = new Error("second");
    await expect(go(h)).rejects.toThrow("first");
    expect(h.term.named("closePane").length).toBe(1);
    expect(await h.env.state.table().load()).toEqual([]);
    expect(h.env.errors.join("\n")).toContain("second");
  });

  test("a pane rename that fails is cosmetic", async () => {
    const h = await ready();
    h.term.fail.renamePane = new Error("rename broke");
    expect(await go(h)).not.toBeNull();
  });

  test("a review reads my earlier threads first; if it cannot, the review waits for a later run", async () => {
    const h = await ready();
    h.prs.threadsOf.set(77, [
      { id: "T1", path: "a.ts", line: 1, author: "me-user", body: "mine", resolved: true },
      { id: "T2", path: "b.ts", line: 2, author: "alice", body: "theirs", resolved: false },
    ]);
    const review = job("77", { kind: "pr", author: "alice", origin: { kind: "github", repo: "o/r" } });
    const slot = await go(h, review, "review");
    const brief = readFileSync(join(slot!.worktree, ".agent-dev", "brief.md"), "utf8");
    expect(brief).toContain("a.ts:1: mine");
    expect(brief).not.toContain("theirs");
    expect(h.prs.named("threads")[0]).toEqual(["threads", 77, { includeResolved: true }]);

    const h2 = await ready();
    h2.prs.fail.threads = new Error("gh down");
    expect(await go(h2, review, "review")).toBeNull();
    expect(await h2.env.state.table().load()).toEqual([]);
    expect(h2.env.errors.join(" ")).toContain("could not read its review threads");
  });

  test("a review claims nothing on the board and gets a detached tree", async () => {
    const h = await ready();
    const slot = await go(h, job("77", { kind: "pr", author: "alice", origin: { kind: "github", repo: "o/r" } }), "review");
    expect(h.board.calls).toEqual([]);
    expect(h.prs.named("prForBranch")).toEqual([]);
    expect(fwd(slot!.worktree)).toEndWith("/.worktrees/review-77");
    expect(slot!.kind).toBe("review");
  });
});
