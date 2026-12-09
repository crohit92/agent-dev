// Every hook event with canned input. No Claude, no herdr, no board.
// PreToolUse fails CLOSED (an error there is a deny); every other event
// fails OPEN (an agent-dev bug must never wedge a worker).

import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdHook, findSlot, HANDLERS, type HookDeps, type SlotDoc } from "../src/hooks/index.ts";
import { SourceError } from "../src/boards/types.ts";
import type { MergeCheck } from "../src/prs/merge-gate.ts";
import { gitOut } from "../src/util/git.ts";

const fwd = (p: string) => p.replace(/\\/g, "/");

let tmp: string;
let wt: string;
let doc: SlotDoc;
let deps: HookDeps & { calls: Record<string, unknown[][]> };

function mc(state: MergeCheck["state"], detail: string = state): MergeCheck {
  return { state, detail, approved: false, copilot: false, checks: "success", conflict: false, url: "", title: "", head: "", waitingMinutes: 0, threads: [], notes: [], requests: [] };
}

function makeDeps(over: Partial<HookDeps> = {}): typeof deps {
  const calls: Record<string, unknown[][]> = {};
  const rec =
    (name: string, ret?: unknown) =>
    async (...args: unknown[]) => {
      (calls[name] ??= []).push(args);
      return ret;
    };
  return {
    calls,
    mergeCheck: rec("mergeCheck", mc("waiting-human", "waiting on a person")) as HookDeps["mergeCheck"],
    setPr: rec("setPr") as HookDeps["setPr"],
    renamePane: rec("renamePane") as HookDeps["renamePane"],
    sweep: rec("sweep") as HookDeps["sweep"],
    comment: rec("comment") as HookDeps["comment"],
    prView: rec("prView", { headRefOid: "h2", reviews: [] }) as HookDeps["prView"],
    viewer: async () => "me-user",
    git: gitOut,
    ...over,
  };
}

const slotPath = () => join(wt, ".agent-dev", "slot.json");
const writeSlot = () => writeFileSync(slotPath(), JSON.stringify(doc));
const outcome = (o: unknown) => writeFileSync(join(wt, ".agent-dev", "outcome.json"), JSON.stringify(o));
const readOutcome = () => JSON.parse(readFileSync(join(wt, ".agent-dev", "outcome.json"), "utf8"));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "agent-dev-hooks-"));
  wt = join(tmp, "wt");
  mkdirSync(join(wt, ".agent-dev"), { recursive: true });
  mkdirSync(join(wt, "src"));
  doc = {
    repo: "r",
    jobId: "1001",
    kind: "issue",
    title: "T",
    url: "u",
    index: 0,
    uxPort: 1,
    mockPort: 2,
    agent: "r-issue-1001",
    worktree: fwd(wt),
    branch: "b",
    pr: null,
    origin: { kind: "ado", org: "o", project: "p" },
    stateDir: fwd(join(tmp, "state")),
    configDir: fwd(join(tmp, "cfg")),
    skill: "S.md",
    reviewRepo: "o/r",
    decisionTag: "needs-decision",
    itemRef: "AB#1001",
  };
  writeSlot();
  writeFileSync(join(wt, ".agent-dev", "brief.md"), "BRIEF");
  outcome({ status: "working" });
  deps = makeDeps();
});

const payload = (over: Record<string, unknown> = {}) => ({ session_id: "s", cwd: fwd(join(wt, "src")), hook_event_name: "x", ...over });

async function hook(event: string, p: unknown, d: HookDeps = deps) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await cmdHook([event], JSON.stringify(p), d, (s) => void out.push(s), (s) => void err.push(s), {});
  return { code, out: out.length ? JSON.parse(out.join("")) : null, err: err.join("\n") };
}
const bash = (command: string) => payload({ tool_name: "Bash", tool_input: { command } });
const decision = (out: any) => out?.hookSpecificOutput?.permissionDecision;
const reason = (out: any): string => out?.hookSpecificOutput?.permissionDecisionReason ?? "";

describe("finding the slot", () => {
  test("walks up to the slot file", () => {
    const found = findSlot(join(wt, "src"))!;
    expect(found.doc.jobId).toBe("1001");
    expect(fwd(found.wt).toLowerCase()).toBe(fwd(realpathSync.native(wt)).toLowerCase());
  });

  test("the slot's folders are exported for the commands a hook runs", async () => {
    const env: Record<string, string | undefined> = {};
    await cmdHook(["Stop"], JSON.stringify(payload({ stop_hook_active: true })), deps, () => {}, () => {}, env);
    expect(env.HERDR_PLUGIN_STATE_DIR).toBe(doc.stateDir);
    expect(env.HERDR_PLUGIN_CONFIG_DIR).toBe(doc.configDir);
  });

  test("no slot file means a person's session: no output", async () => {
    expect(await hook("Stop", { cwd: tmp, stop_hook_active: false })).toMatchObject({ code: 0, out: null });
  });

  test("a missing event is a usage error", async () => {
    expect(await cmdHook([], "{}", deps, () => {}, () => {}, {})).toBe(2);
  });

  test("unreadable input is an empty payload, not a crash", async () => {
    expect(await cmdHook(["Stop"], "not json", deps, () => {}, () => {}, {})).toBe(0);
  });
});

describe("session context", () => {
  test("SessionStart and PostCompact inject the brief and the slot's state", async () => {
    for (const event of ["SessionStart", "PostCompact"]) {
      const { out } = await hook(event, payload());
      expect(out.hookSpecificOutput.hookEventName).toBe(event);
      expect(out.hookSpecificOutput.additionalContext).toContain("BRIEF");
      expect(out.hookSpecificOutput.additionalContext).toContain("UX_PORT=1");
      expect(out.hookSpecificOutput.additionalContext).toContain("AB#1001");
    }
  });
});

describe("PreToolUse", () => {
  test("the never rules", async () => {
    for (const cmd of [
      "git push --force origin b", "git push -f", "git push --force-with-lease", "git push origin +main",
      "git push --force-with-lease=main", "git push -fu origin b", "git push -f;", "(git push -f)",
      "bash -c 'git push --force'", "git -c x=y push --force", "git -C . push -f", '"git" push -f',
      "git add -A", "git add --all", "git add .", "git add -v -A", "git add -- .", "git add ./", "git add :/",
      "git add *", "git add .;", "git -C . add -A", "git stage -A", "git reset --hard HEAD~1", "git reset -q --hard",
      "az repos pr update --id 5 --status completed", 'az repos pr update --status "completed"',
      "az repos pr update --id 5 --status Completed", "gh api -X PUT repos/o/r/pulls/43/merge",
      "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
    ]) {
      expect([cmd, decision((await hook("PreToolUse", bash(cmd))).out)]).toEqual([cmd, "deny"]);
    }
  });

  test("ordinary commands pass", async () => {
    for (const cmd of [
      "git add src/a.py", "git add ./src", "git push -u origin b", "npm test", "gh pr view 42", "cd .. && ls",
      "git push origin b && grep -f pats file", "npm test 2>/dev/null", "curl https://example.com/a/../../b",
      "git commit -m 'fix ../../x in the docs'",
      "cat > .agent-dev/outcome.json <<'EOF'\n{\"status\": \"done\"}\nit's /c/elsewhere\nEOF",
      String.raw`rg '\bfoo\b' src`, String.raw`grep -E '\w+' src/a.py`, String.raw`grep -P '\d+' src/a.py`,
      "cat ../.agent-dev.toml",
    ]) {
      const { out, err } = await hook("PreToolUse", bash(cmd));
      expect([cmd, out, err]).toEqual([cmd, null, ""]);
    }
  });

  test("replying on and resolving a review thread pass", async () => {
    for (const cmd of [
      "gh api repos/{owner}/{repo}/pulls/42/comments/123/replies -f body='Added the test in src/a_test.py'",
      `gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "PRRT_1"}) { thread { isResolved } } }'`,
      "gh api graphql -f query='mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { id } } }' -f id=PRRT_1 -f body='Fixed in the latest push.'",
    ]) {
      expect((await hook("PreToolUse", bash(cmd))).out).toBeNull();
    }
  });

  test("path escapes are denied", async () => {
    for (const cmd of [
      "cd", "cd ~", "cd ~/x", "cd $HOME", "cd .. && cd ..", "cd .. && git -C .. status", "cat ../../x",
      "echo hi > ../../x", "rm -rf /c/Windows/x", "git --git-dir=/c/x/.git status", "pushd ../..",
      String.raw`cat \\server\share\x.txt`, "cat //server/share/x.txt",
    ]) {
      expect([cmd, decision((await hook("PreToolUse", bash(cmd))).out)]).toEqual([cmd, "deny"]);
    }
  });

  test("a UNC path is denied as a path, not as a failed check", async () => {
    const { out } = await hook("PreToolUse", bash(String.raw`cat \\server\share\x.txt`));
    expect(reason(out)).not.toContain("hook check failed");
  });

  test("agent-dev's job files are protected, except outcome.json", async () => {
    const dir = join(wt, ".agent-dev");
    for (const [tool, input] of [
      ["Write", { file_path: join(dir, "slot.json") }],
      ["Edit", { file_path: join(dir, "brief.md") }],
      ["MultiEdit", { file_path: join(dir, "slot.json") }],
      ["Bash", { command: "echo {} > ../.agent-dev/slot.json" }],
      ["Bash", { command: "rm .agent-dev/brief.md" }],
      ["Bash", { command: "rm -rf .agent-dev" }],
    ] as const) {
      expect([tool, decision((await hook("PreToolUse", payload({ tool_name: tool, tool_input: input }))).out)]).toEqual([tool, "deny"]);
    }
    expect((await hook("PreToolUse", payload({ tool_name: "Write", tool_input: { file_path: join(dir, "outcome.json") } }))).out).toBeNull();
  });

  test("a broken slot file denies every tool, and leaves other events open", async () => {
    for (const broken of ["{not json", null]) {
      if (broken === null) rmSync(slotPath());
      else writeFileSync(slotPath(), broken);
      expect(decision((await hook("PreToolUse", bash("npm test"))).out)).toBe("deny");
      const stop = await hook("Stop", payload({ stop_hook_active: false }));
      expect([stop.code, stop.out]).toEqual([0, null]);
      expect(stop.err).toContain("slot.json");
    }
  });

  test("an internal error fails closed, saying why", async () => {
    const { code, out } = await hook("PreToolUse", bash("gh pr merge 5"), makeDeps({ mergeCheck: async () => { throw new TypeError("bad path"); } }));
    expect([code, decision(out)]).toEqual([0, "deny"]);
    expect(reason(out)).toContain("bad path");
  });

  test("paths outside the worktree are denied; inside pass", async () => {
    const outside = join(tmp, "elsewhere");
    for (const [tool, input] of [
      ["Write", { file_path: join(outside, "x.txt") }],
      ["Edit", { file_path: join(outside, "x.txt") }],
      ["Bash", { command: `git -C ${fwd(outside)} status` }],
      ["Bash", { command: `cd ${fwd(outside)} && ls` }],
    ] as const) {
      expect(decision((await hook("PreToolUse", payload({ tool_name: tool, tool_input: input }))).out)).toBe("deny");
    }
    expect((await hook("PreToolUse", payload({ tool_name: "Write", tool_input: { file_path: join(wt, "src", "a.py") } }))).out).toBeNull();
    expect((await hook("PreToolUse", payload({ tool_name: "Write", tool_input: { file_path: "a.py" } }))).out).toBeNull();
  });

  test("a new file through a linked folder that leads out of the worktree is denied", async () => {
    const outside = join(tmp, "elsewhere");
    mkdirSync(outside);
    symlinkSync(outside, join(wt, "src", "out"), "junction");
    const write = (file_path: string) => hook("PreToolUse", payload({ tool_name: "Write", tool_input: { file_path } }));
    expect(decision((await write(join(wt, "src", "out", "new.txt"))).out)).toBe("deny");
    expect(decision((await write(join(wt, "src", "out", "deeper", "new.txt"))).out)).toBe("deny");
    expect((await write(join(wt, "src", "deeper", "new.txt"))).out).toBeNull();
  });

  test("EnterWorktree is denied", async () => {
    expect(decision((await hook("PreToolUse", payload({ tool_name: "EnterWorktree", tool_input: {} }))).out)).toBe("deny");
  });

  test("the merge gate checks the PR named in the command, not the slot's", async () => {
    doc.pr = 42;
    writeSlot();
    for (const cmd of ["gh pr merge 43 --squash", "gh pr merge --squash 43", "gh pr merge https://github.com/o/r/pull/43 --squash"]) {
      const d = makeDeps();
      const { out } = await hook("PreToolUse", bash(cmd), d);
      expect(d.calls.mergeCheck![0]![1]).toBe(43);
      expect(decision(out)).toBe("deny");
      expect(reason(out)).toContain("waiting on a person");
      const okDeps = makeDeps({ mergeCheck: async () => mc("mergeable") });
      expect(await hook("PreToolUse", bash(cmd), okDeps)).toMatchObject({ out: null, err: "" });
    }
  });

  test("every merge in the command is checked, and only the slot's repo", async () => {
    doc.pr = 42;
    writeSlot();
    const answers = [mc("mergeable"), mc("waiting-copilot")];
    const seen: number[] = [];
    const d = makeDeps({ mergeCheck: async (_d, pr) => (seen.push(pr), answers.shift()!) });
    const { out } = await hook("PreToolUse", bash("gh pr merge 42 && gh pr merge 99"), d);
    expect(seen).toEqual([42, 99]);
    expect(reason(out)).toContain("#99");
    for (const cmd of ["gh pr merge 43 -R other/repo", "gh pr merge --repo=other/repo 43", "gh pr merge https://github.com/other/repo/pull/43", "gh pr --repo other/repo merge 43"]) {
      const d2 = makeDeps();
      const r = await hook("PreToolUse", bash(cmd), d2);
      expect(d2.calls.mergeCheck).toBeUndefined();
      expect(decision(r.out)).toBe("deny");
      expect(reason(r.out)).toContain("other/repo");
    }
    for (const cmd of ["gh pr --repo o/r merge 43", "gh pr merge 43 -R o/r"]) {
      const d3 = makeDeps();
      const r = await hook("PreToolUse", bash(cmd), d3);
      expect(d3.calls.mergeCheck![0]![1]).toBe(43);
      expect(decision(r.out)).toBe("deny");
    }
  });

  test("a merge target it cannot read is denied without a check", async () => {
    doc.pr = 42;
    writeSlot();
    const d = makeDeps();
    const { out } = await hook("PreToolUse", bash("gh pr merge my-branch --squash"), d);
    expect(d.calls.mergeCheck).toBeUndefined();
    expect(reason(out)).toContain("my-branch");
  });

  test("with no number, the slot's PR is checked, and a failed check denies", async () => {
    doc.pr = 42;
    writeSlot();
    for (const cmd of ["gh pr merge --squash", "gh pr merge --squash && git pull"]) {
      const seen: number[] = [];
      const d = makeDeps({ mergeCheck: async (_d, pr) => { seen.push(pr); throw new SourceError("gh down"); } });
      const { out } = await hook("PreToolUse", bash(cmd), d);
      expect(seen).toEqual([42]);
      expect(decision(out)).toBe("deny");
      expect(reason(out)).toContain("gh down");
    }
  });

  test("a merge with no PR anywhere is denied", async () => {
    const d = makeDeps();
    expect(decision((await hook("PreToolUse", bash("gh pr merge --squash"), d)).out)).toBe("deny");
    expect(d.calls.mergeCheck).toBeUndefined();
  });
});

describe("PostToolUse", () => {
  test("gh pr create records the PR in the slot, the outcome and the table, and renames the pane", async () => {
    await hook("PostToolUse", payload({ tool_name: "Bash", tool_input: { command: "gh pr create --fill" }, tool_response: { stdout: "https://github.com/o/r/pull/77\n", stderr: "" } }));
    expect(readOutcome()).toEqual({ status: "pr-opened", pr: 77 });
    expect(JSON.parse(readFileSync(slotPath(), "utf8")).pr).toBe(77);
    expect(deps.calls.setPr![0]![1]).toBe(77);
    expect(deps.calls.renamePane![0]![1]).toContain("#77");
  });

  test("with no stdout, the whole response is searched for the PR URL", async () => {
    await hook("PostToolUse", payload({ tool_name: "Bash", tool_input: { command: "gh pr create --fill" }, tool_response: { output: "created https://github.com/o/r/pull/78" } }));
    expect(readOutcome()).toEqual({ status: "pr-opened", pr: 78 });
  });

  test("gh pr merge starts the sweep and writes no outcome of its own", async () => {
    await hook("PostToolUse", payload({ tool_name: "Bash", tool_input: { command: "gh pr merge 77 --squash" }, tool_response: { stdout: "" } }));
    expect(deps.calls.sweep!.length).toBe(1);
    expect(readOutcome().status).toBe("working");
  });

  test("other commands change nothing", async () => {
    const { out } = await hook("PostToolUse", payload({ tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "ok" } }));
    expect(out).toBeNull();
    expect(readOutcome().status).toBe("working");
  });

  test("a block the hook wrote is cleared once any tool runs", async () => {
    for (const [tool, input] of [["Bash", { command: "npm test" }], ["Write", { file_path: "src/a.py" }]] as const) {
      outcome({ status: "blocked", by: "hook", detail: "waiting on a permission prompt: x" });
      await hook("PostToolUse", payload({ tool_name: tool, tool_input: input, tool_response: {} }));
      expect(readOutcome()).toEqual({ status: "working" });
    }
  });

  test("a permission prompt and its answer keep the prompted PR and head", async () => {
    outcome({ status: "working", pr: 42, head: "h1" });
    await hook("PermissionRequest", payload({ tool_name: "Bash", tool_input: { command: "x" } }));
    expect([readOutcome().status, readOutcome().head]).toEqual(["blocked", "h1"]);
    await hook("PostToolUse", payload({ tool_name: "Bash", tool_input: { command: "x" }, tool_response: {} }));
    expect(readOutcome()).toEqual({ status: "working", pr: 42, head: "h1" });
  });

  test("a block the worker wrote is left alone", async () => {
    outcome({ status: "blocked", detail: "need creds" });
    await hook("PostToolUse", payload({ tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: {} }));
    expect(readOutcome()).toEqual({ status: "blocked", detail: "need creds" });
  });
});

describe("Stop", () => {
  test("blocks once without an outcome", async () => {
    const { out } = await hook("Stop", payload({ stop_hook_active: false }));
    expect(out.decision).toBe("block");
    expect(out.reason).toContain(".agent-dev/outcome.json");
  });

  test("the second attempt is let through, so it never loops", async () => {
    expect(await hook("Stop", payload({ stop_hook_active: true }))).toMatchObject({ out: null, err: "" });
  });

  test("a written outcome passes", async () => {
    for (const status of ["pr-opened", "blocked", "needs-decision", "done", "failed", "merged"]) {
      outcome({ status });
      expect((await hook("Stop", payload({ stop_hook_active: false }))).out).toBeNull();
    }
  });
});

describe("Stop after a push", () => {
  async function git(args: string[], cwd = wt) {
    const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${await new Response(p.stderr).text()}`);
    return out.trim();
  }
  async function commit(name: string) {
    writeFileSync(join(wt, name), name);
    await git(["add", name]);
    await git(["commit", "-q", "-m", name]);
    return git(["rev-parse", "HEAD"]);
  }
  let prompted = "";

  beforeEach(async () => {
    const origin = join(tmp, "origin.git");
    await git(["init", "-q", "--bare", origin], tmp);
    await git(["init", "-q", "-b", "b"]);
    writeFileSync(join(wt, ".git", "info", "exclude"), ".agent-dev/\n");
    await git(["remote", "add", "origin", origin]);
    prompted = await commit("a.txt");
    await git(["push", "-q", "-u", "origin", "b"]);
    doc.pr = 42;
    writeSlot();
    outcome({ status: "working", pr: 42, head: prompted });
  });
  const stop = async () => (await hook("Stop", payload({ stop_hook_active: false }))).out;

  test("a pushed new commit writes pr-opened and lets the worker stop", async () => {
    await commit("fix.txt");
    await git(["push", "-q"]);
    expect(await stop()).toBeNull();
    expect(readOutcome()).toEqual({ status: "pr-opened", pr: 42 });
  });

  test("an unpushed commit still blocks", async () => {
    await commit("fix.txt");
    expect((await stop()).decision).toBe("block");
    expect(readOutcome().status).toBe("working");
  });

  test("uncommitted changes still block", async () => {
    await commit("fix.txt");
    await git(["push", "-q"]);
    writeFileSync(join(wt, "src", "wip.py"), "x");
    expect((await stop()).decision).toBe("block");
  });

  test("no push since the prompt still blocks", async () => {
    expect((await stop()).decision).toBe("block");
  });
});

describe("a reviewer's findings are line comments", () => {
  const refused = async (cmd: string) => decision((await hook("PreToolUse", bash(cmd))).out) === "deny";

  test("in a review, a change request, a comment review or a PR comment is refused, saying how to post", async () => {
    doc.kind = "review";
    writeSlot();
    for (const cmd of [
      'gh pr review 77 --request-changes --body "x"',
      'gh pr review 77 -r -b "x"',
      'gh pr review 77 --comment --body "x"',
      'gh pr review 77 -c -b "x"',
      'gh pr comment 77 --body "x"',
      'cd src && gh pr review 77 --request-changes -b "x"',
    ]) {
      expect([cmd, await refused(cmd)]).toEqual([cmd, true]);
    }
    expect(reason((await hook("PreToolUse", bash('gh pr review 77 --comment -b "x"'))).out)).toContain("--input review.json");
  });

  test("in a review, an approval and reading the PR pass", async () => {
    doc.kind = "review";
    writeSlot();
    for (const cmd of ['gh pr review 77 --approve -b "x"', "gh pr diff 77", "gh pr view 77 --comments"]) {
      expect([cmd, await refused(cmd)]).toEqual([cmd, false]);
    }
  });

  test("a worker answering on its own PR may still comment", async () => {
    expect(await refused('gh pr comment 5 --body "fixed in abc123"')).toBe(false);
  });

  const M = "<!-- agent-dev:review -->";
  const review = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      event: "REQUEST_CHANGES",
      body: `${M}\nVerdict: changes requested`,
      comments: [{ path: "src/a.ts", line: 3, side: "RIGHT", body: "handle null" }],
      ...over,
    });
  const POST = "gh api repos/o/r/pulls/77/reviews --input review.json";
  const posting = async (json: string | null, cmd = POST) => {
    doc.kind = "review";
    writeSlot();
    if (json !== null) writeFileSync(join(wt, "review.json"), json);
    return (await hook("PreToolUse", payload({ tool_name: "Bash", cwd: fwd(wt), tool_input: { command: cmd } }))).out;
  };

  test("a review.json with each finding as a line comment is posted; so is an approval with none", async () => {
    expect(await posting(review())).toBeNull();
    expect(await posting(review({ event: "APPROVE", body: `${M}\nVerdict: approve`, comments: [] }))).toBeNull();
    expect(await posting(review({ event: "COMMENT", body: `${M}\nVerdict: approve`, comments: undefined }))).toBeNull();
  });

  test("a review.json whose findings are not line comments is refused, saying what to fix", async () => {
    const cases: Array<[string, string]> = [
      [review({ body: `${M}\nVerdict: changes requested\n\n1. src/a.ts:3 handle null` }), "holds only the marker and the verdict"],
      [review({ comments: [] }), "needs at least one entry"],
      [review({ body: "Verdict: changes requested" }), "must start with the marker line"],
      [review({ body: `${M}\nlooks wrong` }), '"Verdict: approve" or "Verdict: changes requested"'],
      [review({ event: "APPROVE", body: `${M}\nVerdict: approve` }), "an approval has no"],
      [review({ event: "DISMISS" }), '"event" must be'],
      [review({ comments: [{ path: "src/a.ts", body: "x" }] }), 'needs "line"'],
      [review({ comments: [{ line: 3, body: "x" }] }), 'needs "path"'],
      ["{not json", "is not JSON"],
    ];
    for (const [json, why] of cases) {
      const out = await posting(json);
      expect([why, decision(out)]).toEqual([why, "deny"]);
      expect(reason(out)).toContain(why);
    }
  });

  test("a review posted any other way through the API is refused; reading reviews passes", async () => {
    expect(reason(await posting(null, "gh api repos/o/r/pulls/77/reviews --input missing.json"))).toContain("is not there");
    for (const cmd of [
      "gh api repos/o/r/pulls/77/reviews -f event=REQUEST_CHANGES -f body=x",
      "gh api -X POST repos/o/r/pulls/77/reviews",
      "gh api repos/o/r/pulls/77/reviews --input -",
      "gh api repos/o/r/pulls/77/reviews/5/events --input review.json",
      "gh api --method=POST repos/o/r/pulls/77/reviews/5/comments -f body=x",
    ]) {
      expect([cmd, reason(await posting(review(), cmd))]).toEqual([cmd, expect.stringContaining("--input review.json")]);
    }
    for (const cmd of ["gh api repos/o/r/pulls/77/reviews", "gh api repos/o/r/pulls/77/reviews --paginate", "gh api -X GET repos/o/r/pulls/77/reviews"]) {
      expect([cmd, await posting(null, cmd)]).toEqual([cmd, null]);
    }
  });

  test("outside a review, the review API is not checked", async () => {
    expect((await hook("PreToolUse", bash("gh api repos/o/r/pulls/5/reviews -f body=x"))).out).toBeNull();
  });
});

describe("Stop after a review", () => {
  beforeEach(() => {
    doc.kind = "review";
    doc.jobId = "77";
    writeSlot();
  });
  const stopWith = async (reviews: unknown[], head = "h2") => {
    const d = makeDeps({ prView: async (repo, pr) => (d.calls.prView = [[repo, pr]], { headRefOid: head, reviews }), viewer: async () => "Me-User" });
    const out = (await hook("Stop", payload({ stop_hook_active: false }), d)).out;
    expect(d.calls.prView![0]).toEqual(["o/r", 77]);
    return out;
  };

  test("my review on the head writes done", async () => {
    expect(await stopWith([{ author: { login: "me-user" }, state: "CHANGES_REQUESTED", commit: { oid: "h2" } }])).toBeNull();
    expect(readOutcome()).toEqual({ status: "done", detail: "review posted: changes_requested" });
  });

  test("a review of an older head, or by someone else, still blocks", async () => {
    const out = await stopWith([
      { author: { login: "me-user" }, state: "APPROVED", commit: { oid: "h1" } },
      { author: { login: "a-teammate" }, state: "APPROVED", commit: { oid: "h2" } },
    ]);
    expect(out.decision).toBe("block");
  });

  test("a failed read still blocks", async () => {
    const d = makeDeps({ prView: async () => { throw new SourceError("gh down"); } });
    expect((await hook("Stop", payload({ stop_hook_active: false }), d)).out.decision).toBe("block");
    expect(readOutcome().status).toBe("working");
  });
});

describe("permissions", () => {
  test("a permission prompt writes blocked and comments on the item", async () => {
    await hook("PermissionRequest", payload({ tool_name: "Bash", tool_input: { command: "rm -rf build" } }));
    expect(readOutcome()).toMatchObject({ status: "blocked", by: "hook" });
    expect(readOutcome().detail).toContain("rm -rf build");
    expect(deps.calls.comment!.length).toBe(1);
  });

  test("it never overwrites an outcome the worker wrote", async () => {
    outcome({ status: "needs-decision", question: "q" });
    await hook("PermissionRequest", payload({ tool_name: "Bash", tool_input: {} }));
    expect(readOutcome().status).toBe("needs-decision");
  });

  test("a denied permission appends a log line", async () => {
    await hook("PermissionDenied", payload({ tool_name: "Bash", tool_input: { command: "x" }, reason: "classifier" }));
    expect(readFileSync(join(wt, ".agent-dev", "denied.log"), "utf8")).toContain("classifier");
    expect(readOutcome().status).toBe("working");
  });
});

describe("fail open", () => {
  test("a crash in any event but PreToolUse prints one line and returns nothing", async () => {
    const d = makeDeps({ comment: async () => { throw new RangeError("bug"); } });
    const r = await hook("PermissionRequest", payload({ tool_name: "Bash", tool_input: {} }), d);
    expect([r.code, r.out]).toEqual([0, null]);
    expect(r.err).toContain("bug");
  });
});

describe("settings template", () => {
  test("hooks every handled event through agent-dev's hook command", () => {
    const tpl = JSON.parse(readFileSync(join(import.meta.dir, "..", "defaults", "settings.json"), "utf8"));
    expect(Object.keys(tpl.hooks).sort()).toEqual(Object.keys(HANDLERS).sort());
    for (const [event, groups] of Object.entries(tpl.hooks) as [string, any][]) {
      expect(groups[0].hooks[0].command).toBe(`{BIN} hook ${event}`);
    }
    expect(tpl.hooks.PostToolUse[0].matcher).toBe("*"); // the answered-prompt reset runs after any tool
    expect(tpl.hooks.PreToolUse[0].matcher).toBe("Bash|Write|Edit|MultiEdit|NotebookEdit|EnterWorktree");
    expect(existsSync(join(import.meta.dir, "..", "src", "cli.ts"))).toBe(true);
  });
});

describe("the real command", () => {
  test("bun src/cli.ts hook PreToolUse denies a force-push, quickly, from stdin to stdout", async () => {
    const t0 = Date.now();
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "hook", "PreToolUse"], {
      stdin: new TextEncoder().encode(JSON.stringify(bash("git push --force"))),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(decision(JSON.parse(out))).toBe("deny");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  test("a person's own session gets no output at all", async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "hook", "PreToolUse"], {
      stdin: new TextEncoder().encode(JSON.stringify({ cwd: tmp, tool_name: "Bash", tool_input: { command: "git push --force" } })),
      stdout: "pipe",
    });
    expect(await new Response(proc.stdout).text()).toBe("");
    expect(await proc.exited).toBe(0);
  });
});
