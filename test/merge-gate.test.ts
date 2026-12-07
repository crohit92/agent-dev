// The merge gate: one word for what a PR needs before it can land. The one
// deliberate change from herdr-swarm: never mergeable until Copilot has
// reviewed the head commit AND a person (not agent-dev, not a bot, not the
// author) has approved.

import { describe, expect, test } from "bun:test";
import {
  classify,
  cmdMergeCheck,
  COPILOT,
  copilotReviewedHead,
  humanApproved,
  mergeCheck,
  mergeFlags,
  STATES,
  type PrDoc,
} from "../src/prs/merge-gate.ts";
import type { PrHost } from "../src/prs/types.ts";
import { REVIEW_MARKER } from "../src/prs/types.ts";
import { repoConfig } from "./helpers/repo.ts";

const HEAD = "3a28209";
const NOW = Date.parse("2026-12-07T11:00:00Z");
const copilot = (oid = HEAD, at = "2026-12-07T10:32:30Z") => ({ author: { login: COPILOT }, state: "COMMENTED", commit: { oid }, submittedAt: at, body: "<!-- ccr-overview-v2 --> summary" });
const approve = (login = "kamal", body = "", oid = HEAD) => ({ author: { login }, state: "APPROVED", commit: { oid }, submittedAt: "2026-12-07T10:54:25Z", body });

/** A PR that passes every check. Each test breaks one thing. */
function pr(over: Partial<PrDoc> = {}): PrDoc {
  return {
    number: 128,
    url: "https://github.com/o/r/pull/128",
    title: "T",
    state: "OPEN",
    isDraft: false,
    author: { login: "rohit" },
    headRefOid: HEAD,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    statusCheckRollup: [{ name: "build-and-test", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviews: [copilot(), approve()],
    latestReviews: [],
    comments: [],
    commits: [{ oid: HEAD, committedDate: "2026-12-07T10:25:06Z" }],
    ...over,
  };
}

const gate = (doc: PrDoc, threads: Parameters<typeof classify>[1] = [], opts = {}) => classify(doc, threads, { now: NOW, ...opts });

describe("what counts", () => {
  test("Copilot counts only on the head commit", () => {
    expect(copilotReviewedHead(pr())).toBe(true);
    expect(copilotReviewedHead(pr({ reviews: [copilot("6b45783"), approve()] }))).toBe(false);
  });

  test("a person's approval counts; bots, the author and agent-dev's own reviews do not", () => {
    expect(humanApproved(pr())).toBe(true);
    for (const r of [approve("dependabot[bot]"), approve("rohit"), approve("kamal", `${REVIEW_MARKER}\nLooks good`), approve(COPILOT)]) {
      expect(humanApproved(pr({ reviews: [copilot(), r] }))).toBe(false);
    }
  });

  test("only a person's latest verdict counts: changes requested or dismissed after an approval cancels it", () => {
    const later = (state: string) => ({ ...approve(), state, submittedAt: "2026-12-07T11:00:00Z" });
    expect(humanApproved(pr({ reviews: [approve(), later("CHANGES_REQUESTED")] }))).toBe(false);
    expect(humanApproved(pr({ reviews: [approve(), later("DISMISSED")] }))).toBe(false);
    expect(humanApproved(pr({ reviews: [approve(), later("COMMENTED")] }))).toBe(true); // a comment is not a verdict
    expect(humanApproved(pr({ reviews: [approve("ana"), { ...approve("kamal"), state: "CHANGES_REQUESTED" }] }))).toBe(true);
  });
});

describe("the states, first match wins", () => {
  test("every gate passes: mergeable", () => {
    expect(gate(pr())).toMatchObject({ state: "mergeable", approved: true, copilot: true, checks: "success", head: HEAD });
  });

  test("merged and closed", () => {
    expect(gate(pr({ state: "MERGED" })).state).toBe("merged");
    expect(gate(pr({ state: "OPEN", mergedAt: "2026-12-07" })).state).toBe("merged");
    expect(gate(pr({ state: "CLOSED" })).state).toBe("closed");
  });

  test("a draft says to mark it ready", () => {
    expect(gate(pr({ isDraft: true }))).toMatchObject({ state: "changes-requested", detail: expect.stringContaining("draft") });
  });

  test("conflict, or behind the base", () => {
    expect(gate(pr({ mergeStateStatus: "DIRTY" })).state).toBe("conflict");
    expect(gate(pr({ mergeable: "CONFLICTING" })).state).toBe("conflict");
    expect(gate(pr({ mergeStateStatus: "BEHIND" })).detail).toContain("behind");
  });

  test("failing checks name the checks", () => {
    const mc = gate(pr({ statusCheckRollup: [{ name: "build-and-test", conclusion: "FAILURE" }, { context: "lint", state: "ERROR" }] }));
    expect(mc).toMatchObject({ state: "checks-failed", detail: "failing checks: build-and-test, lint" });
  });

  test("changes requested quotes who asked and what", () => {
    const mc = gate(pr({ reviewDecision: "CHANGES_REQUESTED", latestReviews: [{ author: { login: "ana" }, state: "CHANGES_REQUESTED", body: "rename it" }] }));
    expect(mc).toMatchObject({ state: "changes-requested", detail: "changes requested -- ana: rename it" });
  });

  test("open threads block even with an approval, and are carried and counted", () => {
    const t = [{ id: "T1", path: "a.ts", line: 1, author: COPILOT, body: "x" }];
    expect(gate(pr(), t)).toMatchObject({ state: "threads-open", detail: "1 unresolved review thread", threads: t });
    expect(gate(pr(), [...t, ...t]).detail).toBe("2 unresolved review threads");
  });

  test("no Copilot review on the head: waiting-copilot, even when approved and green", () => {
    const mc = gate(pr({ reviews: [copilot("6b45783"), approve()] }));
    expect(mc).toMatchObject({ state: "waiting-copilot", copilot: false });
    expect(mc.waitingMinutes).toBe(34); // since the head commit at 10:25:06
  });

  test("a project that turns the Copilot rule off skips that wait", () => {
    expect(gate(pr({ reviews: [approve()] }), [], { requireCopilot: false }).state).toBe("mergeable");
  });

  test("Copilot reviewed but no person approved: waiting-human", () => {
    expect(gate(pr({ reviews: [copilot(), approve("kamal", REVIEW_MARKER)] }))).toMatchObject({ state: "waiting-human", approved: false });
  });

  test("checks still running: waiting-checks, naming them", () => {
    const mc = gate(pr({ mergeStateStatus: "BLOCKED", statusCheckRollup: [{ name: "build-and-test", status: "IN_PROGRESS", conclusion: "" }] }));
    expect(mc).toMatchObject({ state: "waiting-checks", detail: "checks pending: build-and-test" });
  });

  test("everything passes but a branch rule still blocks: rule-blocked", () => {
    expect(gate(pr({ mergeStateStatus: "BLOCKED" })).state).toBe("rule-blocked");
  });

  test("GitHub not yet sure (UNKNOWN): wait, never merge", () => {
    expect(gate(pr({ mergeStateStatus: "UNKNOWN" })).state).toBe("waiting-checks");
  });

  test("CLEAN alone is never enough: a repo with no review rule is CLEAN before anyone looks", () => {
    expect(gate(pr({ reviews: [copilot()], reviewDecision: "" })).state).toBe("waiting-human");
  });

  test("every state is listed", () => {
    expect(STATES).toEqual([
      "merged",
      "closed",
      "conflict",
      "checks-failed",
      "changes-requested",
      "threads-open",
      "waiting-copilot",
      "waiting-human",
      "mergeable",
      "waiting-checks",
      "rule-blocked",
    ]);
  });
});

describe("notes", () => {
  test("top-level comments and COMMENTED review bodies, oldest first, scrubbed and trimmed", () => {
    const mc = gate(
      pr({
        comments: [{ id: "C2", author: { login: "ana" }, createdAt: "2026-12-07T10:40:00Z", body: "and​ this" }],
        reviews: [copilot(HEAD, "2026-12-07T10:32:30Z"), approve("kamal", "ship it"), { author: { login: "bo" }, state: "COMMENTED", submittedAt: "2026-12-07T10:50:00Z", body: "x".repeat(400), commit: { oid: HEAD } }],
      }),
    );
    expect(mc.notes.map((n) => n.author)).toEqual([COPILOT, "ana", "bo"]);
    expect(mc.notes[1]!.body).toBe("and this");
    expect(mc.notes[2]!.body.length).toBeLessThanOrEqual(300);
  });

  test("empty bodies are skipped", () => {
    expect(gate(pr({ reviews: [{ ...copilot(), body: " " }, approve()] })).notes).toEqual([]);
  });
});

describe("mergeCheck and the command", () => {
  function host(doc: PrDoc, threads: unknown[] = []): PrHost & { threadReads: number } {
    const h = {
      threadReads: 0,
      view: async () => doc,
      threads: async () => {
        h.threadReads++;
        return threads;
      },
    };
    return h as unknown as PrHost & { threadReads: number };
  }

  test("reads the PR and its threads from the review repo", async () => {
    const h = host(pr(), [{ id: "T", path: "a", line: 1, author: "x", body: "y" }]);
    expect((await mergeCheck(repoConfig(), 128, h)).state).toBe("threads-open");
  });

  test("a merged or closed PR skips the thread read", async () => {
    const h = host(pr({ state: "MERGED" }));
    await mergeCheck(repoConfig(), 128, h);
    expect(h.threadReads).toBe(0);
  });

  test("no review repo is an error naming the repo", async () => {
    const repo = repoConfig();
    delete repo.review;
    repo.auto_merge_authors = [];
    await expect(mergeCheck(repo, 1, host(pr()))).rejects.toThrow("repo 'r' has no [repo.review]");
  });

  test("flags follow the project's merge method and branch rule", () => {
    expect(mergeFlags(repoConfig())).toEqual(["--merge"]);
    const r = repoConfig();
    r.merge_method = "squash";
    r.delete_branch = true;
    expect(mergeFlags(r)).toEqual(["--squash", "--delete-branch"]);
  });

  test("exit 0 mergeable, 1 not yet, 2 usage or failure", async () => {
    const lines: string[] = [];
    const deps = (doc: PrDoc) => ({ loadRepos: () => [repoConfig()], host: host(doc), print: (s: string) => void lines.push(s), warn: () => {}, now: () => NOW });
    expect(await cmdMergeCheck(["r", "128"], deps(pr()))).toBe(0);
    expect(JSON.parse(lines[0]!).state).toBe("mergeable");
    expect(await cmdMergeCheck(["r", "128"], deps(pr({ reviews: [] })))).toBe(1);
    expect(await cmdMergeCheck(["r"], deps(pr()))).toBe(2);
    expect(await cmdMergeCheck(["r", "x1"], deps(pr()))).toBe(2);
    expect(await cmdMergeCheck(["nope", "1"], deps(pr()))).toBe(2);
    const broken = { ...deps(pr()), host: { view: async () => { throw new (await import("../src/boards/types.ts")).SourceError("gh down"); } } as unknown as PrHost };
    expect(await cmdMergeCheck(["r", "1"], broken)).toBe(2);
  });
});
