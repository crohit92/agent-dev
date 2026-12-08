// The board fields a stage fills or sets, worked out from the project file
// and the merged PR. Pure functions, so every rule is one test.

import { describe, expect, test } from "bun:test";
import { countLines, fillValues, setValues } from "../src/boards/fields.ts";

describe("fillValues: only empty fields, only from the project file", () => {
  const stage = { state: "In Progress", fill_if_empty: { "Microsoft.VSTS.Scheduling.Effort": "1", "Custom.CountryPicklist": "All Countries", "Custom.Missing": "x" } };

  test("an absent or empty field is filled; a value a person set is kept, even 0", () => {
    const fields = { "Microsoft.VSTS.Scheduling.Effort": 0, "Custom.CountryPicklist": "" };
    expect(fillValues(stage, fields)).toEqual({ "Custom.CountryPicklist": "All Countries", "Custom.Missing": "x" });
  });

  test("a stage with nothing to fill fills nothing", () => {
    expect(fillValues({ state: "In Progress" }, {})).toEqual({});
  });
});

describe("setValues: the merged PR's numbers in place of the placeholders", () => {
  const ctx = { pr: 20, devLines: 120, testLines: 30 };

  test("a value that is only a number placeholder becomes a number; text keeps its words", () => {
    const stage = {
      state: "Done",
      set: { "Custom.AI_Usage": "Yes", "Custom.AI_Lines_Generated_Dev": "{dev_lines}", "Custom.Note": "Lines added by PR #{pr}", "Custom.All": "{lines}", "Custom.Flag": true },
    };
    expect(setValues(stage, ctx)).toEqual({
      "Custom.AI_Usage": "Yes",
      "Custom.AI_Lines_Generated_Dev": 120,
      "Custom.Note": "Lines added by PR #20",
      "Custom.All": 150,
      "Custom.Flag": true,
    });
  });

  test("set_if_tests is added only when the PR added test lines, and wins over set", () => {
    const stage = { state: "Done", set: { "Custom.QA": "No" }, set_if_tests: { "Custom.QA": "Yes", "Custom.QA_Lines": "{test_lines}" } };
    expect(setValues(stage, ctx)).toEqual({ "Custom.QA": "Yes", "Custom.QA_Lines": 30 });
    expect(setValues(stage, { ...ctx, testLines: 0 })).toEqual({ "Custom.QA": "No" });
  });

  test("with no PR, {pr} is empty and the counts are 0", () => {
    expect(setValues({ state: "Done", set: { "Custom.Note": "PR #{pr}", "Custom.N": "{dev_lines}" } }, { pr: null, devLines: 0, testLines: 0 })).toEqual({ "Custom.Note": "PR #", "Custom.N": 0 });
  });
});

describe("countLines: test files by the project's patterns, everything else is dev", () => {
  const files = [
    { path: "src/a.ts", additions: 100 },
    { path: "src/a.test.ts", additions: 20 },
    { path: "e2e/journey.spec.ts", additions: 7 },
    { path: "tools/test_x.py", additions: 3 },
    { path: "tools/atest_x.py", additions: 5 },
  ];

  test("fusion's patterns, the ones close.py uses", () => {
    expect(countLines(files, ["**/*.test.ts", "e2e/**", "**/test_*.py"])).toEqual({ devLines: 105, testLines: 30 });
  });

  test("no patterns: every line is a dev line", () => {
    expect(countLines(files, [])).toEqual({ devLines: 135, testLines: 0 });
  });

  test("Windows separators in a path still match", () => {
    expect(countLines([{ path: "e2e\\a.ts", additions: 4 }], ["e2e/**"])).toEqual({ devLines: 0, testLines: 4 });
  });
});
