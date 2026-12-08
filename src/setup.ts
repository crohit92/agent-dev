// `setup` (once per machine) and `init` (once per repo).
//
// setup: checks the tools (doctor), links mod/ into Claude Code's skills
// folder so /agent-dev resolves in every session, and writes user.toml
// from the example when there is none. An existing file or folder is never touched.
//
// init: appends a [[repo]] entry for a checkout to user.toml, from what
// git already knows (the main checkout, the GitHub repo of origin) plus the
// Azure DevOps board flags. It writes a starter .agent-dev.toml at the root
// when the project has none. Everything is checked to load before anything is written.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ConfigError, parse, PROJECT_FILE, readProjectFile, samePath } from "./config/load.ts";
import { USER_DEFAULTS } from "./config/schema.ts";
import { git, ROOT } from "./engine/env.ts";

export const EXAMPLE_USER = join(ROOT, "examples", "user.example.toml");
export const EXAMPLE_PROJECT = join(ROOT, "examples", "project.example.toml");
export const EXAMPLE_CRITERIA = join(ROOT, "examples", "review-criteria.example.md");

export function skillsHome(env: Record<string, string | undefined> = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "skills");
}

/** Links `path` to `target` (a junction on Windows: no admin rights needed). Returns one line saying what happened. */
export function linkMod(target: string, path: string): string {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    st = null;
  }
  if (st?.isSymbolicLink()) {
    let same = false;
    try {
      same = realpathSync(path) === realpathSync(target);
    } catch {
      same = false;
    }
    if (same) return `ok       ${path} -> ${target}`;
    const old = readlinkSync(path);
    unlinkSync(path); // removes the link only, never what it points at
    symlinkSync(target, path, "junction");
    return `relinked ${path} -> ${target} (was ${old})`;
  }
  if (st) return `skipped  ${path}: a real ${st.isDirectory() ? "folder" : "file"} is there, not a link; move it away and run again`;
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "junction");
  return `linked   ${path} -> ${target}`;
}

export function writeUserConfig(path: string): string {
  if (existsSync(path)) return `ok       ${path} (yours; setup never overwrites it)`;
  // The personal file's name before user.toml: moved, so its settings carry over.
  const old = join(dirname(path), "harness.toml");
  if (existsSync(old)) {
    renameSync(old, path);
    return `renamed  ${old} -> ${path}`;
  }
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(EXAMPLE_USER, path);
  return `wrote    ${path}: replace its example repo with yours, or run /agent-dev init in each checkout`;
}

// ---------------------------------------------------------------- init

export class InitError extends Error {
  override name = "InitError";
}

const USAGE = "usage: agent-dev init --path DIR --ado-org URL --ado-project NAME [--ado-tag TAG] [--id ID] [--github OWNER/REPO] [--pick-agent]";
const FLAGS = new Set(["--path", "--id", "--github", "--ado-org", "--ado-project", "--ado-tag"]);
const SWITCHES = new Set(["--pick-agent"]);
const OWNER_REPO = /^[\w.-]+\/[\w.-]+$/;
const GITHUB_REMOTE = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)(?:www\.)?github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

export function parseInitArgs(argv: string[]): Record<string, string> {
  const opts: Record<string, string> = {};
  let i = 0;
  while (i < argv.length) {
    const flag = argv[i]!;
    if (SWITCHES.has(flag)) {
      opts[flag.slice(2)] = "true";
      i += 1;
      continue;
    }
    const value = argv[i + 1];
    if (!FLAGS.has(flag) || value === undefined || !value.trim()) throw new InitError(USAGE);
    opts[flag.slice(2)] = value;
    i += 2;
  }
  if (!opts.path || !opts["ado-org"] || !opts["ado-project"]) throw new InitError(USAGE);
  if (opts.github && !OWNER_REPO.test(opts.github)) throw new InitError(`--github takes OWNER/REPO, not '${opts.github}'`);
  return opts;
}

export function githubRepo(url: string): string | null {
  return GITHUB_REMOTE.exec(url.trim())?.[1] ?? null;
}

const tomlStr = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\x00-\x1f\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "repo";

async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  const r = await git(cwd, args);
  return r.ok ? r.out.trim() : null;
}

/** The repo's main checkout: a linked worktree gives the checkout it came from. */
async function mainCheckout(path: string): Promise<string> {
  const common = await gitOut(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common === null) throw new InitError(`${path} is not in a git checkout`);
  if (basename(common) === ".git") return dirname(common).split("\\").join("/");
  const top = await gitOut(path, ["rev-parse", "--show-toplevel"]);
  if (!top) throw new InitError(`${path} is in a git repo with no working tree`);
  return top;
}

/** Adds `line` to git's own exclude file (never .gitignore), once. */
async function exclude(root: string, line: string): Promise<boolean> {
  let common = await gitOut(root, ["rev-parse", "--git-common-dir"]);
  if (common === null) return false;
  if (!/^([A-Za-z]:)?[\\/]/.test(common)) common = join(root, common);
  const file = join(common, "info", "exclude");
  mkdirSync(dirname(file), { recursive: true });
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split(/\r?\n/).includes(line)) return false;
  writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
  return true;
}

/**
 * What else a project needs: the review criteria file its project file names
 * (written only when absent), and agent-dev's folders kept out of git.
 */
async function projectFiles(root: string, starter: string | null): Promise<string[]> {
  const out: string[] = [];
  let criteria = "";
  try {
    const text = starter ?? readFileSync(join(root, PROJECT_FILE), "utf8");
    const doc = Bun.TOML.parse(text) as Record<string, unknown>;
    criteria = typeof doc.criteria === "string" ? doc.criteria : "";
  } catch {
    criteria = ""; // no project file to read yet (origin has one): nothing to add
  }
  if (criteria) {
    const file = join(root, criteria);
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      copyFileSync(EXAMPLE_CRITERIA, file);
      out.push(`wrote    ${file}: what reviewers check; edit it, then commit it`);
    }
  }
  for (const line of [".agent-dev/", "/.worktrees/"]) {
    if (await exclude(root, line)) out.push(`added    ${line} to .git/info/exclude, so git never shows it`);
  }
  return out;
}

/** `init`: 0 the repo is in user.toml and has a project file; 1 origin already has one (pull it). */
export async function initRepo(opts: Record<string, string>, userPath: string, say: (l: string) => void): Promise<number> {
  const root = await mainCheckout(opts.path!);
  const remote = await gitOut(root, ["remote", "get-url", "origin"]);
  const gh = opts.github || (remote ? githubRepo(remote) : null);
  if (!gh) throw new InitError(`${root}: ${remote ? `origin is ${remote}, not a github.com repo` : "it has no origin remote"}. Pull requests live on GitHub: pass --github OWNER/REPO`);
  const id = opts.id || slug(basename(root));

  const current = existsSync(userPath) ? readFileSync(userPath, "utf8") : null;
  // Comment lines are ignored, so a starter written from an older example still counts as untouched.
  const settings = (text: string) => text.split(/\r?\n/).filter((l) => !/^\s*(#|$)/.test(l)).join("\n");
  const fresh = current === null || !current.trim() || settings(current) === settings(readFileSync(EXAMPLE_USER, "utf8"));
  let doc: Record<string, unknown> = {};
  if (!fresh) {
    try {
      doc = Bun.TOML.parse(current!) as Record<string, unknown>;
    } catch (err) {
      throw new InitError(`could not parse ${userPath}: ${(err as Error).message}; fix it, then run init again`);
    }
  }
  const kept = (Array.isArray(doc.repo) ? doc.repo : []) as Array<Record<string, unknown>>;
  const have = kept.find((r) => typeof r.path === "string" && samePath(r.path, root));
  if (!have && kept.some((r) => r.id === id)) throw new InitError(`${userPath} has a repo '${id}' already: pass --id`);

  const block = [
    "[[repo]]",
    `id   = ${tomlStr(id)}`,
    `path = ${tomlStr(root)}`,
    "",
    "  [[repo.source]]",
    '  kind    = "ado"',
    `  org     = ${tomlStr(opts["ado-org"]!)}`,
    `  project = ${tomlStr(opts["ado-project"]!)}`,
    ...(opts["ado-tag"] ? [`  tag     = ${tomlStr(opts["ado-tag"])}`] : []),
    "",
    "  [repo.review]",
    '  kind = "github"',
    `  repo = ${tomlStr(gh)}`,
    "",
    ...(opts["pick-agent"]
      ? [
          ["  [repo.pick]", "the promoting agent, for you"],
          ["  agent       = true", "move the next item to ready when a seat is free"],
          [`  agent_model = ${tomlStr(USER_DEFAULTS.pick.agent_model)}`, "the model that chooses the item"],
        ].map(([line, note]) => `${line!.padEnd(45)}# ${note}`).concat("")
      : []),
  ].join("\n");

  // The project file: the team's when there is one; never written when origin has one (pull it instead).
  const projectFile = join(root, PROJECT_FILE);
  const base = (await gitOut(root, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]))?.replace(/^origin\//, "") || null;
  let starter: string | null = null;
  let code = 0;
  let projectLine: string;
  if (existsSync(projectFile)) projectLine = `ok       ${projectFile} (the team's; init never overwrites it)`;
  else if (base && (await git(root, ["cat-file", "-e", `origin/${base}:${PROJECT_FILE}`])).ok) {
    projectLine = `skipped  ${projectFile}: origin/${base} has one already; pull it`;
    code = 1;
  } else {
    starter = readFileSync(EXAMPLE_PROJECT, "utf8");
    if (base && base !== "main") starter = starter.replace('base_branch    = "main"', `base_branch    = ${tomlStr(base)}`);
    projectLine = `wrote    ${projectFile}: match its states to your board, then commit it`;
  }

  let data: string | null = null;
  if (!have) {
    const nl = current?.includes("\r\n") ? "\r\n" : "\n";
    if (fresh) {
      const example = readFileSync(EXAMPLE_USER, "utf8");
      data = example.slice(0, example.search(/^\[\[repo\]\]/m)) + block;
    } else data = `${current!.trimEnd()}${nl}${nl}${block.replaceAll("\n", nl)}`;
  }
  if (data !== null || starter !== null) {
    const text = data ?? current ?? "";
    const policy = starter === null ? null : (Bun.TOML.parse(starter) as Record<string, unknown>);
    try {
      parse(Bun.TOML.parse(text) as Record<string, unknown>, userPath, (p) => (policy && samePath(p, root) ? policy : readProjectFile(p)));
    } catch (err) {
      const why = err instanceof ConfigError ? err.message : (err as Error).message;
      throw new InitError(`the config would not load with this change, so nothing was written: ${why}`);
    }
    if (starter !== null) writeFileSync(projectFile, starter, { flag: "wx" });
    if (data !== null) {
      mkdirSync(dirname(userPath), { recursive: true });
      const tmp = `${userPath}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, data);
        renameSync(tmp, userPath);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
  }
  for (const line of await projectFiles(root, starter)) say(line);
  say(have ? `ok       ${userPath}: repo '${String(have.id)}' is this checkout (edit it there to change it)` : `added    repo '${id}' to ${userPath}: board ado ${opts["ado-project"]}${opts["ado-tag"] ? ` tag ${opts["ado-tag"]}` : ""}, review github ${gh}${opts["pick-agent"] ? ", promoting agent on" : ""}`);
  if (have && opts["pick-agent"] && (have.pick as Record<string, unknown> | undefined)?.agent !== true) {
    say(`skipped  --pick-agent: init never changes a repo already listed; set agent = true under [repo.pick] for '${String(have.id)}' in ${userPath}`);
  }
  say(projectLine);
  say(`next     run \`/agent-dev start\` in a Claude Code session in ${root}; the repo's workers open in that session's herdr workspace`);
  return code;
}
