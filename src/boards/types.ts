// Where work comes from. The engine knows only this interface: it never asks
// which board an item came from, and never builds an item reference itself.
// Azure DevOps is one adapter (ado.ts); a GitHub board is another, later.

import type { RepoConfig, Source, Stage, WorkType } from "../config/schema.ts";
import { RunError } from "../util/run.ts";

/** One board item or pull request, the same shape whatever produced it. */
export interface Job {
  id: string;
  repo: string; // the RepoConfig id this job belongs to
  title: string;
  kind: "issue" | "pr";
  url: string;
  state: string;
  type: string; // a [[types]] name; "" for a pull request
  tags: string[];
  priority: string; // the priority field's value; "" when unset
  releaseDate: string; // the release date field's value; "" when unset
  predecessors: string[]; // ids this item waits on
  successors: string[]; // ids waiting on this item
  description: string;
  author: string; // pull requests only
  branch: string; // pull requests only
  origin: Source | Record<string, unknown>; // the board or review table it came from
}

/** What a claim changed, so it can be undone. Nothing else remembers it. */
export interface ClaimToken {
  itemId: number;
  previousState: string;
  previousTags: string[];
  how: "state" | "command";
}

/** What a close knows about the item's PR. `pr` is null for an item done with no PR. */
export interface CloseInfo {
  pr: number | null;
  merged: boolean;
  devLines: number;
  testLines: number;
}

/** The board could not be read or written at all. Never confuse it with "nothing there". */
export class SourceError extends RunError {
  override name = "SourceError";
}

/** Someone else has the item, or it is no longer where we expected. Skip it; never start a second worker. */
export class ClaimLost extends Error {
  override name = "ClaimLost";
}

export interface BoardSource {
  readonly kind: Source["kind"];
  /** Items in their type's ready stage. Decision- and hold-tagged ones included: the queue sorts them out. */
  fetchReady(repo: RepoConfig, src: Source): Promise<Job[]>;
  /** Items in their type's not-ready stage, with their links: the promotion candidates. */
  fetchNotReady(repo: RepoConfig, src: Source): Promise<Job[]>;
  /** The state of each id, for checking predecessors. Unknown ids are left out. */
  states(src: Source, ids: string[]): Promise<Map<string, { type: string; state: string }>>;
  /** not_ready -> ready, as [[types]] says. Throws ClaimLost if the item moved meanwhile. */
  promote(repo: RepoConfig, src: Source, id: string): Promise<void>;
  claim(repo: RepoConfig, src: Source, id: string): Promise<ClaimToken>;
  handBack(repo: RepoConfig, src: Source, token: ClaimToken): Promise<void>;
  /** Merged: the done stage and its fields. Closed unmerged: the removed stage, when the type has one. */
  close(repo: RepoConfig, src: Source, id: string, info: CloseInfo): Promise<void>;
  restoreReady(repo: RepoConfig, src: Source, id: string): Promise<void>;
  comment(src: Source, id: string, text: string): Promise<void>;
  tag(src: Source, id: string, name: string): Promise<void>;
  untag(src: Source, id: string, name: string): Promise<void>;
  /** Whether the board would accept a claim and a close on the item, writing nothing. null: accepted; text: the board's reason. */
  checkMoves(repo: RepoConfig, src: Source, id: string): Promise<{ type: string; claim: string | null; close: string | null }>;
  /** How a commit or PR names the item, such as "AB#123". */
  itemRef(id: string): string;
}

/** Board tags and labels ignore case, and ADO keeps the casing a tag was first made with. */
export function hasTag(tags: readonly string[], name: string): boolean {
  const want = name.toLowerCase();
  return tags.some((t) => t.toLowerCase() === want);
}

/** True when an item with this state and these tags is in the stage. */
export function inStage(stage: Stage | undefined, state: string, tags: readonly string[]): boolean {
  if (!stage || stage.state !== state) return false;
  if (stage.tag && !hasTag(tags, stage.tag)) return false;
  if (stage.no_tag && hasTag(tags, stage.no_tag)) return false;
  return true;
}

/** The tags an item has once moved into `stage`: its tag added, its no_tag removed. */
export function tagsFor(stage: Stage, tags: readonly string[]): string[] {
  let out = [...tags];
  if (stage.no_tag) out = out.filter((t) => t.toLowerCase() !== stage.no_tag!.toLowerCase());
  if (stage.tag && !hasTag(out, stage.tag)) out.push(stage.tag);
  return out;
}

export function typeOf(repo: RepoConfig, name: string): WorkType | undefined {
  return repo.types.find((t) => t.name === name);
}

export function emptyJob(over: Partial<Job> & Pick<Job, "id" | "repo">): Job {
  return {
    title: "",
    kind: "issue",
    url: "",
    state: "",
    type: "",
    tags: [],
    priority: "",
    releaseDate: "",
    predecessors: [],
    successors: [],
    description: "",
    author: "",
    branch: "",
    origin: {},
    ...over,
  };
}
