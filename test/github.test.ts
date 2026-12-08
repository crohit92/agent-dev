// GitHub pull requests through the `gh` CLI. Auth is whatever `gh` is signed
// in with; nothing here holds a token.

import { describe, expect, test } from "bun:test";
import { SourceError } from "../src/boards/types.ts";
import { GitHubPrs, PR_VIEW_FIELDS, prNumberFromOutput } from "../src/prs/github.ts";
import { REVIEW_MARKER } from "../src/prs/types.ts";
import { FakeRunner } from "./helpers/fake-runner.ts";

const VIEWER = { data: { viewer: { login: "me-user" } } };
const REVIEW = { kind: "github" as const, repo: "o/r" };

function gh() {
  return new FakeRunner()
    .json("viewer { login }", VIEWER)
    .json("reviewThreads", { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
}

describe("viewer", () => {
  test("is read once per object", async () => {
    const f = gh();
    const host = new GitHubPrs(f.runner);
    expect(await host.viewer()).toBe("me-user");
    expect(await host.viewer()).toBe("me-user");
    expect(f.calls.length).toBe(1);
    expect(f.calls[0]!.argv.slice(0, 3)).toEqual(["gh", "api", "graphql"]);
  });

  test("no login, or a GraphQL error, is a SourceError; a scope error says how to fix it", async () => {
    await expect(new GitHubPrs(new FakeRunner().json("viewer", { data: { viewer: null } }).runner).viewer()).rejects.toBeInstanceOf(SourceError);
    const scoped = new FakeRunner().json("viewer", { errors: [{ message: "Your token has not been granted the required scopes", type: "INSUFFICIENT_SCOPES" }] });
    await expect(new GitHubPrs(scoped.runner).viewer()).rejects.toThrow("gh auth refresh");
  });

  test("a failed viewer read is not remembered", async () => {
    let n = 0;
    const f = new FakeRunner().on("viewer", () => (n++ === 0 ? { code: 1, stderr: "network" } : { stdout: JSON.stringify(VIEWER) }));
    const host = new GitHubPrs(f.runner);
    await expect(host.viewer()).rejects.toThrow("network");
    expect(await host.viewer()).toBe("me-user");
  });
});

describe("view and threads", () => {
  test("view asks for every field the gate reads", async () => {
    const f = new FakeRunner().json("pr view", { number: 5, state: "OPEN" });
    expect(await new GitHubPrs(f.runner).view("o/r", 5)).toEqual({ number: 5, state: "OPEN" });
    expect(f.calls[0]!.argv).toEqual(["gh", "pr", "view", "5", "--repo", "o/r", "--json", PR_VIEW_FIELDS]);
    for (const k of ["headRefOid", "reviews", "author", "commits", "mergeStateStatus", "statusCheckRollup", "comments"]) {
      expect(PR_VIEW_FIELDS.split(",")).toContain(k);
    }
  });

  test("view of a non-object is a SourceError", async () => {
    await expect(new GitHubPrs(new FakeRunner().json("pr view", [1]).runner).view("o/r", 5)).rejects.toBeInstanceOf(SourceError);
  });

  test("threads keeps only unresolved ones, with path, line and the first comment", async () => {
    const f = new FakeRunner().json("reviewThreads", {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                { id: "T1", isResolved: false, path: "src/a.ts", line: 12, comments: { nodes: [{ author: { login: "copilot-pull-request-reviewer" }, body: "null check" }] } },
                { id: "T2", isResolved: true, path: "src/b.ts", line: 3, comments: { nodes: [] } },
                { id: "T3", isResolved: false, path: "src/c.ts", line: null, originalLine: 40, comments: { nodes: [] } },
              ],
            },
          },
        },
      },
    });
    const threads = await new GitHubPrs(f.runner).threads("o/r", 9);
    expect(threads).toEqual([
      { id: "T1", path: "src/a.ts", line: 12, author: "copilot-pull-request-reviewer", body: "null check", resolved: false },
      { id: "T3", path: "src/c.ts", line: 40, author: "?", body: "", resolved: false },
    ]);
    const all = await new GitHubPrs(f.runner).threads("o/r", 9, { includeResolved: true });
    expect(all.map((t) => [t.id, t.resolved])).toEqual([["T1", false], ["T2", true], ["T3", false]]);
    const argv = f.calls[0]!.argv;
    expect(argv).toContain("owner=o");
    expect(argv).toContain("name=r");
    expect(argv).toContain("number=9");
    expect(argv[argv.indexOf("number=9") - 1]).toBe("-F"); // typed as an Int
  });

  test("every page of threads is read, so an open thread past the first 100 still blocks the merge", async () => {
    const page = (ids: string[], next: string | null) => ({
      data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: ids.map((id) => ({ id, isResolved: false, path: "a", line: 1, comments: { nodes: [] } })) } } } },
    });
    const f = new FakeRunner().on("reviewThreads", (argv) => ({ stdout: JSON.stringify(argv.includes("cursor=c1") ? page(["T101"], null) : page(["T1"], "c1")) }));
    expect((await new GitHubPrs(f.runner).threads("o/r", 9)).map((t) => t.id)).toEqual(["T1", "T101"]);
    expect(f.calls.length).toBe(2);
  });

  test("a repo that is not owner/name is a SourceError", async () => {
    await expect(new GitHubPrs(gh().runner).threads("nope", 1)).rejects.toThrow("owner/name");
  });
});

describe("lists and merge", () => {
  test("openPrs lists up to 200 open PRs with the fields auto-merge needs", async () => {
    const f = new FakeRunner().json("pr list", [{ number: 1, author: { login: "a", is_bot: false }, isDraft: false, headRefOid: "abc", reviews: [] }]);
    const rows = await new GitHubPrs(f.runner).openPrs("o/r");
    expect(rows[0]!.number).toBe(1);
    expect(f.calls[0]!.argv).toEqual(["gh", "pr", "list", "--repo", "o/r", "--state", "open", "--limit", "200", "--json", "number,author,isDraft,headRefOid,reviews"]);
  });

  test("prForBranch finds the open PR whose head is the branch, or null", async () => {
    expect(await new GitHubPrs(new FakeRunner().json("--head issue-1", [{ number: 42 }]).runner).prForBranch("o/r", "issue-1")).toBe(42);
    expect(await new GitHubPrs(new FakeRunner().json("--head issue-1", []).runner).prForBranch("o/r", "issue-1")).toBeNull();
  });

  test("merge passes the flags through", async () => {
    const f = new FakeRunner().on("pr merge", { stdout: "" });
    await new GitHubPrs(f.runner).merge("o/r", 7, ["--merge", "--match-head-commit", "abc"]);
    expect(f.calls[0]!.argv).toEqual(["gh", "pr", "merge", "7", "--repo", "o/r", "--merge", "--match-head-commit", "abc"]);
  });

  test("a failed merge is a SourceError with gh's message", async () => {
    const f = new FakeRunner().fail("pr merge", "Pull request is not mergeable");
    await expect(new GitHubPrs(f.runner).merge("o/r", 7, [])).rejects.toThrow("not mergeable");
  });

  test("files reads every page of the PR's files with their added lines", async () => {
    const f = new FakeRunner().on("/files", { stdout: '{"filename":"src/a.ts","additions":10}\n{"filename":"e2e/b.ts","additions":3}\n\n' });
    expect(await new GitHubPrs(f.runner).files("o/r", 20)).toEqual([
      { path: "src/a.ts", additions: 10 },
      { path: "e2e/b.ts", additions: 3 },
    ]);
    expect(f.calls[0]!.argv).toEqual(["gh", "api", "repos/o/r/pulls/20/files?per_page=100", "--paginate", "--jq", ".[] | {filename, additions}"]);
  });

  test("view asks for the changed-file count the close checks against", () => {
    expect(PR_VIEW_FIELDS.split(",")).toContain("changedFiles");
  });

  test("requestCopilot asks Copilot to review the PR again", async () => {
    const f = new FakeRunner().on("pr edit", { stdout: "" });
    await new GitHubPrs(f.runner).requestCopilot("o/r", 7);
    expect(f.calls[0]!.argv).toEqual(["gh", "pr", "edit", "7", "--repo", "o/r", "--add-reviewer", "@copilot"]);
  });

  test("prNumberFromOutput reads the number from a PR URL", () => {
    expect(prNumberFromOutput("https://github.com/o/r/pull/123\n")).toBe(123);
    expect(prNumberFromOutput("nothing")).toBeNull();
  });
});

describe("reviewQueue", () => {
  const row = (n: number, author: string, reviews: unknown[] = [], head = "h1") => ({
    number: n,
    title: `PR ${n}`,
    author: { login: author },
    isDraft: false,
    headRefName: `b${n}`,
    headRefOid: head,
    url: `https://github.com/o/r/pull/${n}`,
    state: "OPEN",
    reviews,
  });

  test("others' PRs need a review until I have one on the current head", async () => {
    const f = gh().json("pr list", [
      row(1, "alice"),
      row(2, "alice", [{ author: { login: "Me-User" }, commit: { oid: "h1" } }]), // reviewed at this head
      row(3, "alice", [{ author: { login: "me-user" }, commit: { oid: "old" } }]), // reviewed before a push
      row(4, "me-user"), // my own: someone else reviews it
    ]);
    const jobs = await new GitHubPrs(f.runner).reviewQueue(REVIEW, "r");
    expect(jobs.map((j) => j.id)).toEqual(["1", "3"]);
    expect(jobs[0]).toMatchObject({ kind: "pr", repo: "r", title: "PR 1", author: "alice", branch: "b1", state: "OPEN", url: "https://github.com/o/r/pull/1", origin: REVIEW });
  });

  test("a PR where my earlier comments are still open is not reviewed again until they are resolved", async () => {
    const threads = (pr: number) => {
      const open = pr === 1 ? [{ id: "T1", isResolved: false, author: "me-user" }] : pr === 2 ? [{ id: "T2", isResolved: true, author: "me-user" }, { id: "T3", isResolved: false, author: "alice" }] : [];
      return {
        data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: open.map((t) => ({ id: t.id, isResolved: t.isResolved, path: "a", line: 1, comments: { nodes: [{ author: { login: t.author }, body: "x" }] } })) } } } },
      };
    };
    const f = gh()
      .json("pr list", [row(1, "alice"), row(2, "alice"), row(3, "alice"), row(4, "me-user")])
      .on("reviewThreads", (argv) => ({ stdout: JSON.stringify(threads(Number(argv.find((a) => a.startsWith("number="))!.slice(7)))) }));
    const jobs = await new GitHubPrs(f.runner).reviewQueue(REVIEW, "r");
    expect(jobs.map((j) => j.id)).toEqual(["2", "3"]);
    const asked = f.calls.filter((c) => c.argv.join(" ").includes("reviewThreads")).map((c) => c.argv.find((a) => a.startsWith("number=")));
    expect(asked).toEqual(["number=1", "number=2", "number=3"]); // never for my own PR
  });

  test("a malformed row is a SourceError", async () => {
    await expect(new GitHubPrs(gh().json("pr list", [{ title: "no number" }]).runner).reviewQueue(REVIEW, "r")).rejects.toBeInstanceOf(SourceError);
  });
});

test("the review marker is an HTML comment, so it is invisible on GitHub", () => {
  expect(REVIEW_MARKER).toBe("<!-- agent-dev:review -->");
});
