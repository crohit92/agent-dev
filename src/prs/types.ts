// Where pull requests live. GitHub only today, and that is where Copilot is.
import type { Job } from "../boards/types.ts";
import type { Review } from "../config/schema.ts";

/**
 * Every review agent-dev posts starts with this line. GitHub hides HTML
 * comments, and the merge gate skips reviews that carry it, so agent-dev's
 * own approval never counts as the person a merge needs. It is a rule
 * agent-dev keeps for itself, not a security wall.
 */
export const REVIEW_MARKER = "<!-- agent-dev:review -->";

export interface ReviewThread {
  id: string;
  path: string;
  line: number | null;
  author: string;
  body: string;
  resolved?: boolean;
}

export interface PrReview {
  id?: string;
  author?: { login?: string };
  commit?: { oid?: string };
  body?: string;
  state?: string;
  submittedAt?: string;
}

export interface PrRow {
  number: number;
  author: { login?: string; is_bot?: boolean };
  isDraft?: boolean;
  headRefOid?: string;
  reviews?: PrReview[];
}

export interface PrHost {
  viewer(): Promise<string>;
  openPrs(repo: string): Promise<PrRow[]>;
  prForBranch(repo: string, branch: string): Promise<number | null>;
  view(repo: string, pr: number): Promise<Record<string, unknown>>;
  /** Every page of the PR's review threads, Copilot's included: the unresolved ones, or all of them. */
  threads(repo: string, pr: number, opts?: { includeResolved?: boolean }): Promise<ReviewThread[]>;
  merge(repo: string, pr: number, flags: string[]): Promise<void>;
  /** Every file the PR changes, with its added lines. */
  files(repo: string, pr: number): Promise<Array<{ path: string; additions: number }>>;
  /** Asks Copilot to review the PR's head again. */
  requestCopilot(repo: string, pr: number): Promise<void>;
  /**
   * Others' open PRs that have no review from the signed-in account on their
   * head commit, and none of its own earlier review threads still unresolved:
   * a reviewer whose last comments are still open would only repeat them.
   */
  reviewQueue(review: Review, repoId: string): Promise<Job[]>;
}
