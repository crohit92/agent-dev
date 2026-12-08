// agent-dev, given fusion's project file, writes exactly what fusion's own
// claim.py and close.py write, so fusion no longer needs either script.
//
// fixtures/fusion-python-rules.json is the scripts' own output: their pure
// rules (claim.to_fill, close.lines, close.ops) run on the sample items below,
// with no board and no network. Regenerate it the same way if the scripts change.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AdoBoard } from "../src/boards/ado.ts";
import { countLines } from "../src/boards/fields.ts";
import { FakeRunner } from "./helpers/fake-runner.ts";
import { repoConfig, SRC } from "./helpers/repo.ts";

type Op = { op: string; path: string; value: unknown };
const PY = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "fusion-python-rules.json"), "utf8")) as {
  claim: Array<{ type: string; fields: Record<string, unknown>; filled: Record<string, unknown> }>;
  close: Array<{ type: string; tags: string; files: Array<{ path: string; additions: number }>; dev: number; qa: number; document: Op[] }>;
};

function plainRepo() {
  const r = repoConfig();
  r.claim_command = [];
  r.close_command = [];
  return r;
}

/** The single real write agent-dev sends, for an item in `state` with `fields` and `tags`. */
async function written(state: string, type: string, tags: string, fields: Record<string, unknown>, act: (b: AdoBoard) => Promise<unknown>): Promise<Op[]> {
  const item = { id: 1001, rev: 7, fields: { "System.WorkItemType": type, "System.State": state, "System.Tags": tags, ...fields } };
  const az = new FakeRunner().json((a) => a.includes("get"), item).json((a) => a.includes("patch"), item);
  await act(new AdoBoard(az.runner));
  const writes = az.calls.map((c, i) => [c, i] as const).filter(([c]) => c.argv.includes("patch") && !c.argv.join(" ").includes("validateOnly"));
  expect(writes.length).toBe(1);
  return az.body(writes[0]![1]) as Op[];
}

/** A patch as field -> value, whatever the op order or add/replace: what the board ends up holding. */
function asFields(ops: Op[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const o of ops) if (o.path.startsWith("/fields/")) out[o.path.slice(8)] = o.value;
  return out;
}

describe("fusion's claim, as claim.py does it", () => {
  for (const c of PY.claim) {
    test(`${c.type} with ${Object.keys(c.fields).length ? JSON.stringify(c.fields) : "no fields set"}`, async () => {
      const ops = await written("Committed", c.type, "fusion", c.fields, (b) => b.claim(plainRepo(), SRC, "1001"));
      expect(asFields(ops)).toEqual({ "System.State": "In Progress", ...c.filled });
    });
  }
});

describe("fusion's close of a merged PR, as close.py does it", () => {
  for (const c of PY.close) {
    test(`${c.type}, ${c.dev} dev and ${c.qa} test lines, tags '${c.tags}'`, async () => {
      const repo = plainRepo();
      // The line split: fusion's test_files patterns count what close.is_test counts.
      expect(countLines(c.files, repo.close.test_files)).toEqual({ devLines: c.dev, testLines: c.qa });
      const ops = await written("In Progress", c.type, c.tags, {}, (b) => b.close(repo, SRC, "1001", { pr: 20, merged: true, devLines: c.dev, testLines: c.qa }));
      expect(asFields(ops)).toEqual(asFields(c.document));
      expect(ops[0]).toEqual({ op: "test", path: "/rev", value: 7 }); // and agent-dev also refuses a stale write
    });
  }
});
