// The shipped skills exist, are namespaced, and carry no mechanical rule a hook owns.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILLS = join(import.meta.dir, "..", "skills");
const read = (name: string) => readFileSync(join(SKILLS, name, "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
const WORKERS = ["agent-dev-work-on-issue", "agent-dev-review-pr"];

describe("skills", () => {
  test("each skill has frontmatter naming it", () => {
    for (const name of readdirSync(SKILLS)) {
      const m = /^---\nname: (\S+)\ndescription: .+\n---\n/.exec(read(name));
      expect(m?.[1]).toBe(name);
    }
  });

  test("the worker skills point at the outcome file and never ask", () => {
    for (const name of WORKERS) {
      expect(read(name)).toContain(".agent-dev/outcome.json");
      expect(read(name)).toContain("Never call `AskUserQuestion`");
    }
  });

  test("the work skill tags a question only when the brief names a tag", () => {
    expect(read("agent-dev-work-on-issue")).toContain("If your brief names a decision tag");
  });

  test("the work skill says how to reply on and resolve a thread", () => {
    const t = read("agent-dev-work-on-issue");
    expect(t).toContain("`threads-open`");
    expect(t).toContain("/replies");
    expect(t).toContain("resolveReviewThread(input: {threadId:");
  });

  test("the work skill leaves the merge and the push outcome to agent-dev, and says what the gate waits for", () => {
    const t = read("agent-dev-work-on-issue");
    expect(t).toContain("the\n   plugin merges it");
    expect(t).not.toContain("gh pr merge");
    expect(t).not.toContain('"status": "merged"');
    expect(t).toContain("Copilot");
  });

  test("the review skill reads criteria from the base checkout and diffs with gh only", () => {
    const t = read("agent-dev-review-pr");
    expect(t).toContain("gh pr diff");
    expect(t).not.toContain("gh pr checkout");
  });

  test("the review skill posts one review, a line comment per finding, as the brief says", () => {
    const t = read("agent-dev-review-pr");
    const flat = t.split(/\s+/).join(" ");
    expect(flat).toContain("Post ONE review, with every finding as its own line comment");
    expect(flat).toContain('your brief\'s "How to post your review" says');
    expect(flat).toContain("--input review.json");
    for (const flag of ["--approve", "--request-changes", "--comment"]) expect(t).not.toContain(flag);
    expect(t).not.toContain('"status": "done"');
  });

  test("the review skill never repeats an earlier comment of its own", () => {
    const t = read("agent-dev-review-pr").split(/\s+/).join(" ");
    expect(t).toContain("Never post a comment that repeats one of your earlier comments");
    expect(t).toContain("starts a review only once all of them are resolved");
  });

  test("no skill names another tool's files", () => {
    for (const name of readdirSync(SKILLS)) {
      expect(read(name)).not.toContain(".swarm/");
      expect(read(name)).not.toContain(".harness.toml");
    }
  });
});
