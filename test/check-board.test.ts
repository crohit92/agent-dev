// check-board: before any worker starts, ask the board whether agent-dev's
// claim and close would be accepted, and name what is missing.

import { describe, expect, test } from "bun:test";
import { cmdCheckBoard } from "../src/engine/check-board.ts";
import { harness, job } from "./helpers/engine.ts";

describe("check-board", () => {
  test("checks one ready item of each listed type; 0 when every move is accepted", async () => {
    const h = await harness();
    h.board.ready = [job("1", { type: "Bug" }), job("2", { type: "Bug" }), job("3", { type: "Product Backlog Item" })];
    expect(await cmdCheckBoard(h.env, [h.repo], [])).toBe(0);
    expect(h.board.named("checkMoves").map((c) => c[1])).toEqual(["3", "1"]); // one per type, in the project's order
    expect(h.env.lines.join("\n")).toContain("r: Bug AB#1: claim ok, close ok");
  });

  test("a refused move is 1 and names ADO's reason; a type with no ready item says so", async () => {
    const h = await harness();
    h.board.ready = [job("1", { type: "Bug" })];
    h.board.checks.set("1", { type: "Bug", claim: "TF401320: Effort is required", close: null });
    expect(await cmdCheckBoard(h.env, [h.repo], [])).toBe(1);
    const out = h.env.lines.join("\n");
    expect(out).toContain("r: Bug AB#1: claim REFUSED (TF401320: Effort is required), close ok");
    expect(out).toContain("r: Product Backlog Item: no ready item to check; pass --item ID");
  });

  test("--item checks that item only", async () => {
    const h = await harness();
    expect(await cmdCheckBoard(h.env, [h.repo], ["--item", "77"])).toBe(0);
    expect(h.board.named("checkMoves").map((c) => c[1])).toEqual(["77"]);
    expect(h.board.named("fetchReady")).toEqual([]);
  });

  test("a board that cannot be read is 2", async () => {
    const h = await harness();
    h.board.fail.fetchReady = new Error("HTTP 403");
    expect(await cmdCheckBoard(h.env, [h.repo], [])).toBe(2);
    expect(await cmdCheckBoard(h.env, [h.repo], ["--item"])).toBe(2);
  });
});
