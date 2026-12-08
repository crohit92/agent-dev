// setup (once per machine) and init (once per repo). Both write only what is
// missing, and init checks the result loads before it writes anything.

import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/config/load.ts";
import { githubRepo, initRepo, linkMod, parseInitArgs, writeUserConfig } from "../src/setup.ts";
import { gitMust } from "./helpers/engine.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "agent-dev-setup-"));
const ROOT = join(import.meta.dir, "..");

describe("setup", () => {
  test("links the mod into the skills folder once, and relinks a stale link", () => {
    const home = tmp();
    const target = join(home, "mod-a");
    mkdirSync(target);
    expect(linkMod(target, join(home, "skills", "agent-dev"))).toContain("linked");
    expect(realpathSync(join(home, "skills", "agent-dev"))).toBe(realpathSync(target));
    expect(linkMod(target, join(home, "skills", "agent-dev"))).toContain("ok");
    const other = join(home, "mod-b");
    mkdirSync(other);
    expect(linkMod(other, join(home, "skills", "agent-dev"))).toContain("relinked");
    expect(realpathSync(join(home, "skills", "agent-dev"))).toBe(realpathSync(other));
  });

  test("a real folder where the link goes is never touched", () => {
    const home = tmp();
    mkdirSync(join(home, "skills", "agent-dev"), { recursive: true });
    expect(linkMod(join(ROOT, "mod"), join(home, "skills", "agent-dev"))).toContain("skipped");
    expect(lstatSync(join(home, "skills", "agent-dev")).isSymbolicLink()).toBe(false);
  });

  test("moves the personal file from its old name, harness.toml, keeping its settings", () => {
    const cfg = tmp();
    writeFileSync(join(cfg, "harness.toml"), "# mine\n");
    expect(writeUserConfig(join(cfg, "user.toml"))).toContain("renamed");
    expect(readFileSync(join(cfg, "user.toml"), "utf8")).toBe("# mine\n");
    expect(existsSync(join(cfg, "harness.toml"))).toBe(false);
  });

  test("an existing user.toml wins; the old file is left alone", () => {
    const cfg = tmp();
    writeFileSync(join(cfg, "user.toml"), "# new\n");
    writeFileSync(join(cfg, "harness.toml"), "# old\n");
    expect(writeUserConfig(join(cfg, "user.toml"))).toContain("ok");
    expect(readFileSync(join(cfg, "user.toml"), "utf8")).toBe("# new\n");
    expect(existsSync(join(cfg, "harness.toml"))).toBe(true);
  });

  test("writes user.toml from the example only when there is none", () => {
    const cfg = tmp();
    expect(writeUserConfig(join(cfg, "user.toml"))).toContain("wrote");
    writeFileSync(join(cfg, "user.toml"), "# mine\n");
    expect(writeUserConfig(join(cfg, "user.toml"))).toContain("ok");
    expect(readFileSync(join(cfg, "user.toml"), "utf8")).toBe("# mine\n");
  });
});

describe("init", () => {
  test("flags: --path and both ADO flags are required; --github takes owner/repo", () => {
    expect(parseInitArgs(["--path", "C:/r", "--ado-org", "https://dev.azure.com/o", "--ado-project", "P"])).toMatchObject({ path: "C:/r" });
    for (const bad of [[], ["--path"], ["--path", "C:/r"], ["--path", "C:/r", "--ado-org", "o"], ["--path", "C:/r", "--ado-org", "o", "--ado-project", "p", "--github", "nope"], ["--bogus", "x"]]) {
      expect(() => parseInitArgs(bad)).toThrow();
    }
  });

  test("--pick-agent takes no value, anywhere in the flags", () => {
    const base = ["--path", "C:/r", "--ado-org", "https://dev.azure.com/o", "--ado-project", "P"];
    expect(parseInitArgs([...base, "--pick-agent"])).toMatchObject({ "pick-agent": "true", "ado-project": "P" });
    expect(parseInitArgs(["--pick-agent", ...base])).toMatchObject({ "pick-agent": "true", path: "C:/r" });
    expect(parseInitArgs(base)["pick-agent"]).toBeUndefined();
  });

  test("reads OWNER/REPO from any github.com remote form", () => {
    expect(githubRepo("https://github.com/AIZ-GL/GSSP-CL-fusion.git")).toBe("AIZ-GL/GSSP-CL-fusion");
    expect(githubRepo("git@github.com:o/r.git")).toBe("o/r");
    expect(githubRepo("https://me@github.com/o/r")).toBe("o/r");
    expect(githubRepo("https://dev.azure.com/o/p/_git/r")).toBeNull();
  });

  async function checkout() {
    const t = tmp();
    const repo = join(t, "My Repo");
    mkdirSync(repo);
    await gitMust(repo, ["init", "-q", "-b", "main"]);
    await gitMust(repo, ["remote", "add", "origin", "https://github.com/o/my-repo.git"]);
    return { t, repo, cfg: join(t, "cfg", "user.toml") };
  }
  const opts = (repo: string, extra: Record<string, string> = {}) => ({ path: repo, "ado-org": "https://dev.azure.com/o", "ado-project": "P", "ado-tag": "mine", ...extra });

  test("adds the repo to a fresh user.toml and writes a starter project file; the result loads", async () => {
    const { repo, cfg } = await checkout();
    const lines: string[] = [];
    expect(await initRepo(opts(repo), cfg, (l) => void lines.push(l))).toBe(0);
    const text = readFileSync(cfg, "utf8");
    expect(text).toContain('id   = "my-repo"');
    expect(text).toContain('tag     = "mine"');
    expect(text).toContain('repo = "o/my-repo"');
    expect(existsSync(join(repo, ".agent-dev.toml"))).toBe(true);
    const repos = parse(Bun.TOML.parse(text) as never, cfg);
    expect(repos.map((r) => r.id)).toEqual(["my-repo"]);
    expect(repos[0]!.types.map((t) => t.name)).toEqual(["Product Backlog Item", "Bug"]);
    expect(lines.join("\n")).toContain("/agent-dev start");
  });

  test("a starter user.toml whose comments differ from today's example still has its example repo replaced", async () => {
    const { repo, cfg, t } = await checkout();
    mkdirSync(join(t, "cfg"), { recursive: true });
    const older = readFileSync(join(ROOT, "examples", "user.example.toml"), "utf8").replace(/^# .*$/m, "# an older header\r");
    writeFileSync(cfg, older);
    expect(await initRepo(opts(repo), cfg, () => {})).toBe(0);
    const repos = parse(Bun.TOML.parse(readFileSync(cfg, "utf8")) as never, cfg);
    expect(repos.map((r) => r.id)).toEqual(["my-repo"]);
  });

  test("a user.toml with a changed setting is the person's: init adds to it", async () => {
    const { repo, cfg, t } = await checkout();
    mkdirSync(join(t, "cfg"), { recursive: true });
    writeFileSync(cfg, readFileSync(join(ROOT, "examples", "user.example.toml"), "utf8").replace("cap          = 1", "cap          = 2"));
    await expect(initRepo(opts(repo), cfg, () => {})).resolves.toBeDefined();
    expect(readFileSync(cfg, "utf8")).toContain('id            = "example"');
  });

  test("the starter project file names every section a project sets, and needs no script of the project's", async () => {
    const { repo, cfg } = await checkout();
    await initRepo(opts(repo), cfg, () => {});
    const text = readFileSync(join(repo, ".agent-dev.toml"), "utf8");
    for (const section of ["[pick]", "[close]", "[types.claimed.fill_if_empty]", "[types.done.set]", "[types.done.set_if_tests]", "[gates]"]) {
      expect(text).toContain(section);
    }
    expect(text).not.toMatch(/^claim_command/m);
    expect(text).not.toMatch(/^close_command/m);
    expect(text).toContain("agent-dev check-board");
  });

  test("it also writes the review criteria file the project file names, when there is none", async () => {
    const { repo, cfg } = await checkout();
    await initRepo(opts(repo), cfg, () => {});
    const criteria = join(repo, ".claude", "review-criteria.md");
    expect(readFileSync(criteria, "utf8")).toContain("# Review criteria");
    writeFileSync(criteria, "ours\n");
    await initRepo(opts(repo), cfg, () => {});
    expect(readFileSync(criteria, "utf8")).toBe("ours\n");
  });

  test("it keeps agent-dev's folders out of git: the job folder and the worktrees", async () => {
    const { repo, cfg } = await checkout();
    await initRepo(opts(repo), cfg, () => {});
    await initRepo(opts(repo), cfg, () => {});
    const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8").split(/\r?\n/);
    expect(exclude.filter((l) => l === ".agent-dev/").length).toBe(1);
    expect(exclude.filter((l) => l === "/.worktrees/").length).toBe(1);
    expect((await gitMust(repo, ["status", "--porcelain", "--untracked-files=all"])).split(/\r?\n/).some((l) => l.includes(".worktrees"))).toBe(false);
  });

  test("an existing project file is the team's and is never touched; a repo already listed stays", async () => {
    const { repo, cfg } = await checkout();
    writeFileSync(join(repo, ".agent-dev.toml"), "criteria = \"x.md\"\n");
    await initRepo(opts(repo), cfg, () => {});
    const before = readFileSync(cfg, "utf8");
    const lines: string[] = [];
    expect(await initRepo(opts(repo), cfg, (l) => void lines.push(l))).toBe(0);
    expect(readFileSync(cfg, "utf8")).toBe(before);
    expect(readFileSync(join(repo, ".agent-dev.toml"), "utf8")).toBe('criteria = "x.md"\n');
    expect(lines.join("\n")).toContain("is this checkout");
  });

  test("an id another repo already has is refused, and nothing is written", async () => {
    const { repo, cfg, t } = await checkout();
    mkdirSync(join(t, "cfg"), { recursive: true });
    writeFileSync(cfg, '[[repo]]\nid = "my-repo"\npath = "C:/elsewhere"\n');
    await expect(initRepo(opts(repo), cfg, () => {})).rejects.toThrow("pass --id");
    expect(existsSync(join(repo, ".agent-dev.toml"))).toBe(false);
  });

  test("--pick-agent switches the promoting agent on for the new repo; the result loads", async () => {
    const { repo, cfg } = await checkout();
    const lines: string[] = [];
    expect(await initRepo(opts(repo, { "pick-agent": "true" }), cfg, (l) => void lines.push(l))).toBe(0);
    const text = readFileSync(cfg, "utf8");
    expect(text).toContain("[repo.pick]");
    const repos = parse(Bun.TOML.parse(text) as never, cfg);
    expect(repos[0]!.pick.agent).toBe(true);
    expect(text).toMatch(/^ {2}agent_model = "sonnet" +# the model that chooses the item$/m);
    expect(repos[0]!.pick.agent_model).toBe("sonnet");
    expect(lines.join("\n")).toContain("promoting agent on");
  });

  test("without --pick-agent the promoting agent stays off", async () => {
    const { repo, cfg } = await checkout();
    await initRepo(opts(repo), cfg, () => {});
    const text = readFileSync(cfg, "utf8");
    expect(text).not.toContain("[repo.pick]");
    expect(parse(Bun.TOML.parse(text) as never, cfg)[0]!.pick.agent).toBe(false);
  });

  test("--pick-agent never changes a repo already listed, and says how to switch it on", async () => {
    const { repo, cfg } = await checkout();
    await initRepo(opts(repo), cfg, () => {});
    const before = readFileSync(cfg, "utf8");
    const lines: string[] = [];
    expect(await initRepo(opts(repo, { "pick-agent": "true" }), cfg, (l) => void lines.push(l))).toBe(0);
    expect(readFileSync(cfg, "utf8")).toBe(before);
    expect(lines.join("\n")).toContain("skipped  --pick-agent");
  });

  test("--pick-agent with a project file that has no ready_tag is refused, and nothing is written", async () => {
    const { repo, cfg } = await checkout();
    writeFileSync(join(repo, ".agent-dev.toml"), readFileSync(join(ROOT, "examples", "project.example.toml"), "utf8").replace(/^ready_tag .*$/m, ""));
    await expect(initRepo(opts(repo, { "pick-agent": "true" }), cfg, () => {})).rejects.toThrow("pick.ready_tag");
    expect(existsSync(cfg)).toBe(false);
  });

  test("a remote that is not on GitHub needs --github", async () => {
    const { repo, cfg } = await checkout();
    await gitMust(repo, ["remote", "set-url", "origin", "https://dev.azure.com/o/p/_git/r"]);
    await expect(initRepo(opts(repo), cfg, () => {})).rejects.toThrow("--github OWNER/REPO");
    expect(await initRepo(opts(repo, { github: "o/r" }), cfg, () => {})).toBe(0);
  });
});
