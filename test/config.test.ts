// Config is two files whose keys are split by owner, not a chain of overrides.
// The property that matters: a person cannot switch off a project's gates or
// rules, and a project cannot choose a person's seats. It is enforced by
// structure, so it is tested by structure.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, load, parse, PROJECT_FILE, readProjectFile, repoAt, repoById, samePath } from "../src/config/load.ts";

const ROOT = join(import.meta.dir, "..");
const toml = (text: string) => Bun.TOML.parse(text) as Record<string, unknown>;

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "agent-dev-config-"));
}

const REPO = `
[[repo]]
id = "r"
path = "C:/repos/r"
`;

/** Loads a personal file (TOML text) over a project file (TOML text). */
function loadWith(user: string, project = "") {
  return parse(toml(user), "harness.toml", () => toml(project));
}

function fails(user: string, project: string, ...parts: string[]): void {
  let err: unknown;
  try {
    loadWith(user, project);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  for (const p of parts) expect((err as Error).message).toContain(p);
}

describe("shipped examples", () => {
  test("the personal example loads over the project example", () => {
    const repos = load(join(ROOT, "examples/harness.example.toml"), () =>
      Bun.TOML.parse(readFileSync(join(ROOT, "examples/project.example.toml"), "utf8")) as Record<string, unknown>,
    );
    expect(repos.map((r) => r.id)).toEqual(["example"]);
    expect(repos[0]!.types.map((t) => t.name)).toEqual(["Product Backlog Item", "Bug"]);
    expect(repos[0]!.pick.ready_tag).toBe("ready");
    expect(repos[0]!.pick.agent).toBe(false);
  });

  test("fusion's policy, rewritten as a project file, loads under its personal entry", () => {
    const dir = tmp();
    writeFileSync(join(dir, PROJECT_FILE), readFileSync(join(ROOT, "test/fixtures/fusion.agent-dev.toml")));
    const user = `
[defaults]
cap = 2
loop_minutes = 3
[[repo]]
id = "fusion"
path = "${dir.replace(/\\/g, "/")}"
workspace = "GSSP Fusion"
  [[repo.source]]
  kind = "ado"
  org = "https://dev.azure.com/AIZ-Global"
  project = "GT.Digital-GlobalSelfService"
  tag = "fusion"
  [repo.review]
  kind = "github"
  repo = "AIZ-GL/GSSP-CL-fusion"
  [repo.pick]
  agent = true
`;
    const [r] = parse(toml(user), "harness.toml", readProjectFile);
    expect(r!.source[0]!.tag).toBe("fusion");
    expect(r!.merge_method).toBe("merge");
    expect(r!.delete_branch).toBe(false);
    expect(r!.gates).toEqual({ lint: "npm run lint", build: "npm run build", rules: "npm run rules" });
    expect(r!.pick).toEqual({
      ready_tag: "ready",
      hold_tags: ["blocked", "needs-decision"],
      priority_field: "Microsoft.VSTS.Common.BacklogPriority",
      priority_order: [],
      release_date_first: true,
      release_date_field: "Microsoft.VSTS.Scheduling.TargetDate",
      agent: true,
      agent_model: "sonnet",
    });
    expect(r!.types.find((t) => t.name === "Bug")!.ready).toEqual({ state: "Committed" });
  });
});

describe("ownership", () => {
  test("the project file overrides a shipped default", () => {
    expect(loadWith(REPO, `[gates]\ntest = "npm test"`)[0]!.gates).toEqual({ test: "npm test" });
  });

  test("the personal file cannot set a project key", () => {
    fails(`${REPO}gates = { test = "echo skipped" }`, "", "'gates'", "project policy");
    fails(`${REPO}merge_method = "squash"`, "", "'merge_method'");
    fails(`${REPO}criteria = "mine.md"`, "", "'criteria'");
  });

  test("the project file cannot set a personal key", () => {
    fails(REPO, "cap = 9", "sets 'cap'", "personal");
    fails(REPO, "ceiling = 20", "sets 'ceiling'");
    fails(REPO, `[[source]]\nkind = "ado"`, "sets 'source'");
  });

  test("the personal file overrides a shipped default for its own key", () => {
    expect(loadWith(`${REPO}cap = 5`)[0]!.cap).toBe(5);
  });

  test("defaults apply when neither file sets anything", () => {
    const [r] = loadWith(REPO);
    expect(r).toMatchObject({
      cap: 2,
      ceiling: 8,
      review_cap: 1,
      loop_minutes: 10,
      worktree_root: ".worktrees",
      ports: { ux_base: 5173, mock_base: 5099, stride: 100 },
      gates: {},
      types: [],
      branch: "issue-{id}-{slug}",
      base_branch: "main",
      assignee: "me",
      merge_method: "squash",
      delete_branch: true,
      require_copilot: true,
      copilot_wait_minutes: 30,
      workspace: "",
    });
    expect(r!.pick.agent).toBe(false);
    expect(r!.review).toBeUndefined();
  });

  test("[defaults] follows the personal rule and has no id, path or workspace", () => {
    fails(`[defaults]\ngates = {}\n${REPO}`, "", "[defaults]", "'gates'");
    fails(`[defaults]\nbogus = 1\n${REPO}`, "", "[defaults]", "unknown key 'bogus'");
    fails(`[defaults]\nworkspace = "W"\n${REPO}`, "", "unknown key 'workspace'");
    expect(loadWith(`[defaults]\ncap = 1\n${REPO}`)[0]!.cap).toBe(1);
  });
});

describe("pick is split by sub-key", () => {
  test("the personal file sets the agent switch and model", () => {
    const [r] = loadWith(`${REPO}[repo.pick]\nagent_model = "opus"`);
    expect(r!.pick.agent_model).toBe("opus");
  });

  test("the personal file cannot set how items are chosen", () => {
    fails(`${REPO}[repo.pick]\nready_tag = "mine"`, "", "'pick.ready_tag'", ".agent-dev.toml");
    fails(`${REPO}[repo.pick]\npriority_field = "X"`, "", "'pick.priority_field'");
    fails(`${REPO}[repo.pick]\nrelease_date_first = false`, "", "'pick.release_date_first'");
  });

  test("the project file cannot switch the agent on", () => {
    fails(REPO, `[pick]\nagent = true`, "'pick.agent'", "harness.toml");
  });

  test("unknown pick keys are rejected in either file", () => {
    fails(`${REPO}[repo.pick]\nturbo = true`, "", "unknown key 'pick.turbo'");
    fails(REPO, `[pick]\nturbo = true`, "unknown key 'pick.turbo'");
  });

  test("[defaults] pick reaches every repo, and a repo's own pick wins", () => {
    const [r] = loadWith(`[defaults]\npick = { agent_model = "opus" }\n${REPO}[repo.pick]\nagent = false`);
    expect(r!.pick.agent_model).toBe("opus");
  });

  test("the release date flag needs the field name", () => {
    fails(REPO, `[pick]\nrelease_date_first = true`, "'pick.release_date_field'");
  });
});

const WITH_SOURCE = `${REPO}
  [[repo.source]]
  kind = "ado"
  org = "https://dev.azure.com/o"
  project = "p"
  tag = "t"
`;
const PBI = `
[[types]]
name = "Product Backlog Item"
not_ready = { state = "New" }
ready = { state = "Committed" }
claimed = { state = "In Progress" }
done = { state = "Done" }
`;

describe("the promoting agent needs what it reads", () => {
  test("on, with a ready tag, a not_ready stage and a source, it loads", () => {
    const [r] = loadWith(`${WITH_SOURCE}  [repo.pick]\n  agent = true`, `[pick]\nready_tag = "ready"\n${PBI}`);
    expect(r!.pick.agent).toBe(true);
  });

  test("on without a ready tag fails", () => {
    fails(`${WITH_SOURCE}  [repo.pick]\n  agent = true`, PBI, "'pick.ready_tag'");
  });

  test("on with no type that has a not_ready stage fails", () => {
    fails(`${WITH_SOURCE}  [repo.pick]\n  agent = true`, `[pick]\nready_tag = "ready"\n${PBI.replace(/not_ready.*\n/, "")}`, "'not_ready'");
  });

  test("on with no board source fails", () => {
    fails(`${REPO}[repo.pick]\nagent = true`, `[pick]\nready_tag = "ready"\n${PBI}`, "[[repo.source]]");
  });
});

describe("types are a list", () => {
  test("any number of types, each with its own stages", () => {
    const spike = PBI.replace("Product Backlog Item", "Spike").replace('"Committed"', '"Approved"');
    const [r] = loadWith(REPO, PBI + spike);
    expect(r!.types.map((t) => t.name)).toEqual(["Product Backlog Item", "Spike"]);
    expect(r!.types[1]!.ready.state).toBe("Approved");
  });

  test("a stage can need a tag, or its absence", () => {
    const [r] = loadWith(REPO, PBI.replace('ready = { state = "Committed" }', 'ready = { state = "To Do", no_tag = "blocked" }'));
    expect(r!.types[0]!.ready).toEqual({ state: "To Do", no_tag: "blocked" });
  });

  test("a type listed twice fails, in any case", () => {
    fails(REPO, PBI + PBI.replace("Product Backlog Item", "product backlog item"), "twice");
  });

  test("a type missing a required stage fails naming it", () => {
    fails(REPO, PBI.replace(/claimed.*\n/, ""), "'types.0.claimed'");
  });

  test("a stage with an unknown key fails", () => {
    fails(REPO, PBI.replace('done = { state = "Done" }', 'done = { state = "Done", colour = "green" }'), "types.0.done");
  });
});

describe("fields a stage fills or sets", () => {
  const TYPE = `
[[types]]
name = "Product Backlog Item"
ready = { state = "Committed" }

  [types.claimed]
  state = "In Progress"
  [types.claimed.fill_if_empty]
  "Microsoft.VSTS.Scheduling.Effort" = "1"

  [types.done]
  state = "Done"
  [types.done.set]
  "Custom.AI_Usage" = "Yes"
  "Custom.AI_Lines_Generated_Dev" = "{dev_lines}"
  "Custom.AI_Additional_Comments_Dev" = "Lines added by PR #{pr}"
  [types.done.set_if_tests]
  "Custom.AI_Lines_Generated_QA_Automation" = "{test_lines}"
`;

  test("claimed fills fields only when empty; done sets fields, and more when the PR added test lines", () => {
    const [r] = loadWith(REPO, TYPE);
    expect(r!.types[0]!.claimed.fill_if_empty).toEqual({ "Microsoft.VSTS.Scheduling.Effort": "1" });
    expect(r!.types[0]!.done.set).toEqual({
      "Custom.AI_Usage": "Yes",
      "Custom.AI_Lines_Generated_Dev": "{dev_lines}",
      "Custom.AI_Additional_Comments_Dev": "Lines added by PR #{pr}",
    });
    expect(r!.types[0]!.done.set_if_tests).toEqual({ "Custom.AI_Lines_Generated_QA_Automation": "{test_lines}" });
  });

  test("numbers and true/false are values too", () => {
    const [r] = loadWith(REPO, TYPE.replace('"Custom.AI_Usage" = "Yes"', '"Custom.AI_Usage" = true\n  "Custom.Count" = 3'));
    expect(r!.types[0]!.done.set).toMatchObject({ "Custom.AI_Usage": true, "Custom.Count": 3 });
  });

  test("an unknown placeholder fails, naming the field and the placeholder", () => {
    fails(REPO, TYPE.replace("{dev_lines}", "{lines_added}"), "'types.0.done.set.Custom.AI_Lines_Generated_Dev'", "{lines_added}");
  });

  test("a field name that is not a reference name fails, naming it", () => {
    fails(REPO, TYPE.replace('"Custom.AI_Usage"', '"AI Usage"'), "AI Usage");
  });

  test("how test lines are counted: a list of file patterns, none by default, project-owned", () => {
    expect(loadWith(REPO)[0]!.close.test_files).toEqual([]);
    expect(loadWith(REPO, '[close]\ntest_files = ["**/*.test.ts", "e2e/**"]')[0]!.close.test_files).toEqual(["**/*.test.ts", "e2e/**"]);
    fails(REPO, '[close]\ntest_files = "x"', "'close.test_files'");
    fails(`${REPO}[repo.close]\ntest_files = []`, "", "'close'", "project policy");
  });
});

describe("loud failure", () => {
  test("a missing personal file names its path", () => {
    expect(() => load(join(tmp(), "nope.toml"))).toThrow(/config not found: .*nope\.toml/);
  });

  test("bad TOML names the file", () => {
    const f = join(tmp(), "harness.toml");
    writeFileSync(f, "[[repo]\nid = ");
    expect(() => load(f)).toThrow(/could not parse .*harness\.toml/);
  });

  test("a repo missing id or path names the key", () => {
    fails(`[[repo]]\npath = "C:/x"`, "", "missing required key: id");
    fails(`[[repo]]\nid = "x"`, "", "missing required key: path");
  });

  test("no repos is an error, not an empty list", () => {
    fails(`[defaults]\ncap = 1`, "", "no [[repo]] entries");
  });

  test("an unknown key is rejected, never ignored", () => {
    fails(`${REPO}colour = "blue"`, "", "unknown key 'colour'");
    fails(REPO, `colour = "blue"`, "unknown key 'colour'");
    fails(`theme = "dark"\n${REPO}`, "", "unknown top-level key 'theme'");
  });

  test("an unknown source key or kind is rejected", () => {
    fails(`${WITH_SOURCE}  colour = "blue"`, "", "source.0");
    fails(`${REPO}[[repo.source]]\nkind = "jira"\norg = "o"\nproject = "p"`, "", "kind must be one of ['ado']");
    fails(`${REPO}[[repo.source]]\nkind = "ado"\norg = "o"`, "", "'source.0.project'");
  });

  test("a duplicate repo id is rejected", () => {
    fails(`${REPO}\n[[repo]]\nid = "r"\npath = "C:/repos/other"`, "", "duplicate [[repo]] id 'r'");
  });
});

describe("types of values", () => {
  const cases: Array<[string, string, string]> = [
    [`${REPO}cap = -1`, "", "'cap'"],
    [`${REPO}cap = "2"`, "", "'cap'"],
    [`${REPO}review_cap = 1.5`, "", "'review_cap'"],
    [`${REPO}ceiling = 0`, "", "'ceiling'"],
    [`${REPO}cap = 3\nceiling = 2`, "", "'ceiling' must be at least cap"],
    [`${REPO}loop_minutes = 0`, "", "'loop_minutes'"],
    [`${REPO}loop_minutes = 1441`, "", "'loop_minutes'"],
    [`${REPO}args = "--x"`, "", "'args'"],
    [`${REPO}args = ["--permission-mode=auto"]`, "", "dispatch sets them"],
    [`${REPO}args = ["--settings", "x.json"]`, "", "dispatch sets them"],
    [`${REPO}ports = { ux_base = 1 }`, "", "'ports.mock_base'"],
    [REPO, `gates = { lint = 1 }`, "'gates.lint'"],
    [REPO, `assignee = "bob"`, "'assignee' must be 'me' or 'any'"],
    [REPO, `merge_method = "fast"`, "'merge_method'"],
    [REPO, `delete_branch = "yes"`, "'delete_branch' must be true or false"],
    [REPO, `base_branch = ""`, "'base_branch'"],
    [REPO, `require_copilot = "yes"`, "'require_copilot'"],
    [REPO, `copilot_wait_minutes = 0`, "'copilot_wait_minutes'"],
    [`${REPO}require_copilot = false`, "", "project policy"],
    [REPO, `auto_merge_authors = ["app/dependabot"]`, "needs a [repo.review]"],
    [`${REPO}[repo.review]\nkind = "gitlab"\nrepo = "a/b"`, "", "'review.kind'"],
    [`${REPO}[repo.review]\nkind = "github"\nrepo = "nope"`, "", "'review.repo' must be owner/name"],
    [REPO, `[pick]\nhold_tags = "blocked"`, "'pick.hold_tags'"],
    [`${REPO}[repo.pick]\nagent = "yes"`, "", "'pick.agent'"],
  ];
  for (const [user, project, want] of cases) {
    test(want, () => fails(user, project, want));
  }
});

describe("repos are found by path", () => {
  test("workspace is optional", () => {
    expect(loadWith(REPO)[0]!.workspace).toBe("");
    expect(loadWith(`${REPO}workspace = "R"`)[0]!.workspace).toBe("R");
  });

  test("two repos with one checkout are rejected in any spelling", () => {
    fails(`${REPO}\n[[repo]]\nid = "s"\npath = "${process.platform === "win32" ? "c:\\\\repos\\\\R" : "C:/repos/r/"}"`, "", "have one checkout");
  });

  test("samePath ignores slashes, and case on Windows", () => {
    expect(samePath("C:/repos/r", "C:/repos/r/")).toBe(true);
    if (process.platform === "win32") expect(samePath("C:/Repos/R", "c:\\repos\\r")).toBe(true);
    expect(samePath("C:/repos/r", "C:/repos/s")).toBe(false);
  });

  test("repoAt finds the checkout, a folder in it, or a worktree, deepest first", () => {
    const base = tmp();
    const a = join(base, "a");
    const nested = join(a, "inner");
    for (const d of [a, nested, join(a, ".worktrees", "issue-1")]) mkdirSync(d, { recursive: true });
    const repos = parse(
      toml(`[[repo]]\nid = "a"\npath = "${a.replace(/\\/g, "/")}"\n[[repo]]\nid = "inner"\npath = "${nested.replace(/\\/g, "/")}"`),
      "harness.toml",
      () => ({}),
    );
    expect(repoAt(repos, a).id).toBe("a");
    expect(repoAt(repos, join(a, ".worktrees", "issue-1")).id).toBe("a");
    expect(repoAt(repos, nested).id).toBe("inner");
    expect(() => repoAt(repos, base)).toThrow(/in no repo/);
    expect(repoById(repos, "inner").path).toBe(nested.replace(/\\/g, "/"));
    expect(() => repoById(repos, "zzz")).toThrow(/no \[\[repo\]\] with id 'zzz'/);
  });

  test("a repo with no project file loads on the defaults", () => {
    const dir = tmp();
    const [r] = parse(toml(`[[repo]]\nid = "x"\npath = "${dir.replace(/\\/g, "/")}"`), "harness.toml", readProjectFile);
    expect(r!.types).toEqual([]);
  });
});
