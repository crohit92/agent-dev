import { describe, expect, test } from "bun:test";
import { oneLine, scrub } from "../src/util/scrub.ts";

describe("scrub", () => {
  test("drops control and invisible format characters a reader cannot see", () => {
    expect(scrub("a\u001b[31mb​c‮d")).toBe("a[31mbcd");
  });
  test("keeps newlines, tabs and ordinary text in any script", () => {
    expect(scrub("line 1\n\tline 2 é 日本")).toBe("line 1\n\tline 2 é 日本");
  });
  test("oneLine also folds every run of whitespace to one space", () => {
    expect(oneLine("  Fix\n the\t\tlogin ​ page ")).toBe("Fix the login page");
  });
});
