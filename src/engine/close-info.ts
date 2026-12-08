// What a close needs to know about the item's PR: merged or not, and how
// many lines it added, split by the project's test file patterns.

import { countLines } from "../boards/fields.ts";
import { SourceError, type CloseInfo } from "../boards/types.ts";
import type { RepoConfig } from "../config/schema.ts";
import type { Env } from "./env.ts";

export async function closeInfo(env: Env, repo: RepoConfig, pr: number | null): Promise<CloseInfo> {
  if (pr === null) return { pr: null, merged: false, devLines: 0, testLines: 0 };
  // Nowhere to read the PR: the worker said it is finished, so done, never removed.
  if (!repo.review) return { pr, merged: true, devLines: 0, testLines: 0 };
  const view = await env.prs.view(repo.review.repo, pr);
  const state = String(view.state ?? "").toUpperCase();
  const merged = state === "MERGED" || !!view.mergedAt;
  if (!merged && state !== "CLOSED") throw new SourceError(`PR #${pr} is ${state || "unknown"}, not merged or closed`);
  if (!merged) return { pr, merged: false, devLines: 0, testLines: 0 };
  const files = await env.prs.files(repo.review.repo, pr);
  // GitHub lists at most 3,000 files: a larger PR is refused rather than undercounted.
  const expected = Number(view.changedFiles);
  if (Number.isFinite(expected) && files.length !== expected) {
    throw new SourceError(`PR #${pr} changes ${expected} files but ${files.length} were listed; the line counts could be short`);
  }
  return { pr, merged: true, ...countLines(files, repo.close.test_files) };
}
