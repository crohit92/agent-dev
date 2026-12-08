// The board fields a stage fills or sets, from the project file and the
// merged PR. Nothing here names a field: every name and value comes from the
// project's [[types]], so one project's rules never leak into another's.

import type { Stage } from "../config/schema.ts";

export type FieldValue = string | number | boolean;

/** What the close knows about the item's PR. `pr` is null for an item done with no PR. */
export interface PrNumbers {
  pr: number | null;
  devLines: number;
  testLines: number;
}

/** The stage's fill_if_empty fields the item does not have yet. Absent and "" are empty; 0 is a value someone set. */
export function fillValues(stage: Stage, fields: Record<string, unknown>): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [name, value] of Object.entries(stage.fill_if_empty ?? {})) {
    const have = fields[name];
    if (have === undefined || have === null || have === "") out[name] = value;
  }
  return out;
}

function fill(value: FieldValue, n: PrNumbers): FieldValue {
  if (typeof value !== "string") return value;
  const nums: Record<string, number> = { dev_lines: n.devLines, test_lines: n.testLines, lines: n.devLines + n.testLines };
  // A value that is only a count is sent as a number: the board's field is an integer.
  const whole = /^\{(dev_lines|test_lines|lines)\}$/.exec(value);
  if (whole) return nums[whole[1]!]!;
  return value.replace(/\{(pr|dev_lines|test_lines|lines)\}/g, (_m, key: string) => (key === "pr" ? (n.pr === null ? "" : String(n.pr)) : String(nums[key])));
}

/** The stage's set fields, plus set_if_tests when the PR added test lines, with the PR's numbers filled in. */
export function setValues(stage: Stage, n: PrNumbers): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [name, value] of Object.entries(stage.set ?? {})) out[name] = fill(value, n);
  if (n.testLines > 0) for (const [name, value] of Object.entries(stage.set_if_tests ?? {})) out[name] = fill(value, n);
  return out;
}

/** Added lines split into test lines (a file matching one of `patterns`) and dev lines (every other file). */
export function countLines(files: Array<{ path: string; additions: number }>, patterns: string[]): { devLines: number; testLines: number } {
  const globs = patterns.map((p) => new Bun.Glob(p));
  let devLines = 0;
  let testLines = 0;
  for (const f of files) {
    const path = f.path.split("\\").join("/");
    if (globs.some((g) => g.match(path))) testLines += f.additions;
    else devLines += f.additions;
  }
  return { devLines, testLines };
}
