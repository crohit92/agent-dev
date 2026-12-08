// What a close needs to know about the item's PR: merged or not, and its
// added lines split by the project's test file patterns.

import { describe, expect, test } from "bun:test";
import { closeInfo } from "../src/engine/close-info.ts";
import { harness, prView } from "./helpers/engine.ts";

describe("closeInfo", () => {
  test("a merged PR: its files are read and its lines counted by the project's patterns", async () => {
    const h = await harness();
    h.repo.close.test_files = ["**/*.test.ts", "e2e/**"];
    h.prs.views.set(20, prView("merged", { changedFiles: 3 }));
    h.prs.filesOf.set(20, [
      { path: "src/a.ts", additions: 100 },
      { path: "src/a.test.ts", additions: 20 },
      { path: "e2e/j.spec.ts", additions: 5 },
    ]);
    expect(await closeInfo(h.env, h.repo, 20)).toEqual({ pr: 20, merged: true, devLines: 100, testLines: 25 });
  });

  test("a PR closed unmerged: no files are read", async () => {
    const h = await harness();
    h.prs.views.set(20, prView("closed"));
    expect(await closeInfo(h.env, h.repo, 20)).toEqual({ pr: 20, merged: false, devLines: 0, testLines: 0 });
    expect(h.prs.named("files")).toEqual([]);
  });

  test("no PR (an item done without one): nothing is read", async () => {
    const h = await harness();
    expect(await closeInfo(h.env, h.repo, null)).toEqual({ pr: null, merged: false, devLines: 0, testLines: 0 });
    expect(h.prs.calls).toEqual([]);
  });

  test("a PR still open is not closed: the error says so, and the sweep keeps the row", async () => {
    const h = await harness();
    h.prs.views.set(20, prView("waiting-human"));
    await expect(closeInfo(h.env, h.repo, 20)).rejects.toThrow("PR #20 is OPEN, not merged or closed");
  });

  test("a file list shorter than the PR's file count is refused rather than undercounted", async () => {
    const h = await harness();
    h.prs.views.set(20, prView("merged", { changedFiles: 4 }));
    h.prs.filesOf.set(20, [{ path: "a.ts", additions: 1 }]);
    await expect(closeInfo(h.env, h.repo, 20)).rejects.toThrow("changes 4 files but 1 were listed");
  });

  test("no review repo to read the PR from: the item goes to done, never to removed", async () => {
    const h = await harness();
    delete h.repo.review;
    h.repo.auto_merge_authors = [];
    expect(await closeInfo(h.env, h.repo, 20)).toEqual({ pr: 20, merged: true, devLines: 0, testLines: 0 });
    expect(h.prs.calls).toEqual([]);
  });
});
