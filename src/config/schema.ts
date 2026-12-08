// What each config file may hold, and the type of every value.
//
// Two files, and every key belongs to exactly one of them:
//
//   personal  harness.toml in agent-dev's config folder: your repos, paths,
//             seats, ports, the board you read (with its tag), the review repo,
//             and whether the promoting agent runs for you.
//   project   .agent-dev.toml at the root of each target project, in git:
//             work item types and their states, how the next item is chosen,
//             review criteria, merge rules, gates.
//
// There is no "which file wins". A file that sets the other file's key fails
// to load, naming the key. Letting the personal file win would let anyone
// switch off a team's gates; letting the project win would let a codebase
// choose your seat count.

import { z } from "zod";

// A day. Longer is no loop, and the mod's timer takes milliseconds.
export const MAX_LOOP_MINUTES = 1440;

// Dispatch sets these on every worker; a personal `args` may not.
export const FORBIDDEN_ARGS = ["--permission-mode", "--dangerously-skip-permissions", "--settings"] as const;

// ---------------------------------------------------------------- project file

/** One board stage of a work item type: its state, and optionally a tag it must or must not carry. */
/** What agent-dev fills in from the merged PR, wherever a field value names it. */
export const PLACEHOLDERS = ["pr", "dev_lines", "test_lines", "lines"] as const;
const PLACEHOLDER = /\{([^{}]*)\}/g;

const FieldValue = z.union([z.string(), z.number(), z.boolean()], { error: "must be text, a number, or true or false" }).superRefine((v, ctx) => {
  if (typeof v !== "string") return;
  for (const m of v.matchAll(PLACEHOLDER)) {
    if (!(PLACEHOLDERS as readonly string[]).includes(m[1]!)) {
      ctx.addIssue({ code: "custom", message: `uses {${m[1]}}, which is not one of ${PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}` });
    }
  }
});

/** Board field reference names, such as Custom.AI_Usage or Microsoft.VSTS.Scheduling.Effort. */
const Fields = z.record(
  z.string().regex(/^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/, { error: (iss) => `has a field name ${JSON.stringify(iss.input)} that is not a reference name like Custom.AI_Usage` }),
  FieldValue,
);

export const Stage = z.strictObject({
  state: z.string().min(1, { error: "must be a state name" }),
  tag: z.string().min(1).optional(),
  no_tag: z.string().min(1).optional(),
  // Filled when the item moves here, only where the field is empty: a value a person set is never touched.
  fill_if_empty: Fields.optional(),
  // Set when the item moves here, whatever was there.
  set: Fields.optional(),
  // Set too, only when the PR added lines in test files.
  set_if_tests: Fields.optional(),
});
export type Stage = z.infer<typeof Stage>;

/**
 * One work item type agent-dev works. A type that is not listed is never
 * worked, so Tasks, Features and Epics are left out by leaving them out.
 * `not_ready` is the stage the promoting agent moves items out of; a type
 * without it is never promoted. `removed` is where an item goes when its PR
 * closes unmerged.
 */
export const WorkType = z.strictObject({
  name: z.string().min(1, { error: "must be the board's type name" }),
  not_ready: Stage.optional(),
  ready: Stage,
  claimed: Stage,
  done: Stage,
  removed: Stage.optional(),
});
export type WorkType = z.infer<typeof WorkType>;

/** How the next item is chosen. All of it is project policy, so everyone on a project gets one order. */
export const ProjectPick = z.strictObject({
  ready_tag: z.string().default(""), // a person adds it once an item is detailed enough
  hold_tags: z.array(z.string().min(1)).default([]), // any of these keeps an item out
  priority_field: z.string().default(""), // empty = keep the board's order
  priority_order: z.array(z.string()).default([]), // text values, highest first; empty = lower number first
  release_date_first: z.boolean().default(false),
  release_date_field: z.string().default(""),
});

export const PROJECT_DEFAULTS = {
  instructions: { code: ["AGENTS.md", "CLAUDE.md"], plan: [] as string[] },
  // Empty on purpose: a guessed `npm test` would report a green run that proved nothing.
  gates: {} as Record<string, string>,
  types: [] as WorkType[],
  branch: "issue-{id}-{slug}",
  base_branch: "main",
  decision_tag: "", // the tag agent-dev writes when it asks a person a question
  criteria: "", // review criteria file, relative to the repo
  assignee: "me" as "me" | "any", // "me" filters on the signed-in account, so no identity lives in config
  auto_merge_authors: [] as string[], // bot logins as `gh pr list --json author` prints them
  merge_method: "squash" as "merge" | "squash" | "rebase",
  delete_branch: true,
  // The merge gate: Copilot must have reviewed the head commit. After this
  // long without that review, the dashboard asks a person what to do.
  require_copilot: true,
  copilot_wait_minutes: 30,
  // How the close counts the PR's added lines: a file matching one of these is a test file.
  close: { test_files: [] as string[] },
  claim_command: [] as string[], // the repo's own claim, `{id}` = the item; exit 3 = someone else got it
  close_command: [] as string[], // the repo's own close, `{id}` and `{pr}`
};

/** Top-level keys of the project file, plus `pick` (shared by name, split by sub-key). */
export const PROJECT_KEYS = new Set([...Object.keys(PROJECT_DEFAULTS), "pick"]);
export const PROJECT_PICK_KEYS = new Set(Object.keys(ProjectPick.shape));

// ---------------------------------------------------------------- personal file

export const AdoSource = z.strictObject({
  kind: z.literal("ado"),
  org: z.string().min(1, { error: "must be the organisation URL" }),
  project: z.string().min(1, { error: "must be the project name" }),
  tag: z.string().min(1).optional(), // the board tag that marks this repo's items
});
// A GitHub board is added here later, as another member of the union.
export const Source = z.discriminatedUnion("kind", [AdoSource], {
  error: (iss) => (iss.code === "invalid_union" ? "kind must be one of ['ado']" : undefined),
});
export type Source = z.infer<typeof Source>;

export const Review = z.strictObject({
  kind: z.literal("github", { error: "kind must be 'github'" }),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, { error: "must be owner/name" }),
});
export type Review = z.infer<typeof Review>;

export const UserPick = z.strictObject({
  agent: z.boolean().default(false), // the promoting agent on or off
  agent_model: z.string().min(1).default("sonnet"),
});
export const USER_PICK_KEYS = new Set(Object.keys(UserPick.shape));

const count = (min: number) =>
  z.number({ error: `must be an integer of ${min} or more` }).int({ error: `must be an integer of ${min} or more` }).min(min, {
    error: `must be an integer of ${min} or more`,
  });

export const Ports = z.strictObject({
  // Derived per slot, never listed: base + index * stride. A list would wrap
  // and hand a new slot the ports a live one still holds.
  ux_base: count(1),
  mock_base: count(1),
  stride: count(1),
});

export const USER_DEFAULTS = {
  workspace: "", // the label of a herdr workspace agent-dev opens; "" = the repo id
  worktree_root: ".worktrees",
  cap: 2, // active work seats; 0 turns work off
  ceiling: 8, // every slot in every phase
  review_cap: 1, // active review seats; 0 turns reviews off
  args: [] as string[],
  loop_minutes: 10,
  ports: { ux_base: 5173, mock_base: 5099, stride: 100 },
  source: [] as Source[],
  review: undefined as Review | undefined,
  pick: { agent: false, agent_model: "sonnet" },
};

export const USER_KEYS = new Set(["id", "path", ...Object.keys(USER_DEFAULTS)]);
/** id and path name one repo, so they mean nothing as a shared default. */
export const DEFAULTS_KEYS = new Set([...USER_KEYS].filter((k) => k !== "id" && k !== "path" && k !== "workspace"));

// ---------------------------------------------------------------- one repo, both files merged

export const RepoConfig = z.strictObject({
  // personal
  id: z.string().min(1),
  path: z.string().min(1),
  workspace: z.string(),
  worktree_root: z.string().min(1),
  cap: count(0),
  ceiling: count(1),
  review_cap: count(0),
  args: z.array(z.string(), { error: "must be a list of strings" }),
  loop_minutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_LOOP_MINUTES, { error: `must be an integer from 1 to ${MAX_LOOP_MINUTES}` }),
  ports: Ports,
  source: z.array(Source),
  review: Review.optional(),
  // project
  instructions: z.record(z.string(), z.array(z.string()), { error: "must be a table of string lists" }),
  gates: z.record(z.string(), z.string(), { error: "must be a table of strings" }),
  types: z.array(WorkType),
  branch: z.string().min(1),
  base_branch: z.string().min(1, { error: "must be a branch name" }),
  decision_tag: z.string(),
  criteria: z.string(),
  assignee: z.enum(["me", "any"], { error: "must be 'me' or 'any'" }),
  auto_merge_authors: z.array(z.string()),
  merge_method: z.enum(["merge", "squash", "rebase"], { error: "must be 'merge', 'squash' or 'rebase'" }),
  delete_branch: z.boolean({ error: "must be true or false" }),
  require_copilot: z.boolean({ error: "must be true or false" }),
  copilot_wait_minutes: count(1),
  close: z.strictObject({ test_files: z.array(z.string().min(1), { error: "must be a list of file patterns" }).default([]) }, { error: "must be a table" }),
  claim_command: z.array(z.string()),
  close_command: z.array(z.string()),
  // both: personal on/off and model, project rules
  pick: ProjectPick.extend(UserPick.shape),
});
export type RepoConfig = z.infer<typeof RepoConfig>;
