// Reads the personal file and each repo's project file, checks who owns each
// key, and returns one checked RepoConfig per repo. See schema.ts for the rule.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, isAbsolute } from "node:path";
import { z } from "zod";
import {
  DEFAULTS_KEYS,
  FORBIDDEN_ARGS,
  PROJECT_DEFAULTS,
  PROJECT_KEYS,
  PROJECT_PICK_KEYS,
  ProjectPick,
  RepoConfig,
  USER_DEFAULTS,
  USER_KEYS,
  USER_PICK_KEYS,
  UserPick,
} from "./schema.ts";

export const PROJECT_FILE = ".agent-dev.toml";

/** Config is missing, malformed, or sets a key its file does not own. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

type Table = Record<string, unknown>;
export type ReadProject = (repoPath: string) => Table;

function isTable(v: unknown): v is Table {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function readToml(path: string): Table {
  if (!existsSync(path)) throw new ConfigError(`config not found: ${path}`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ConfigError(`could not read ${path}: ${(err as Error).message}`);
  }
  try {
    return Bun.TOML.parse(text) as Table;
  } catch (err) {
    throw new ConfigError(`could not parse ${path}: ${(err as Error).message}`);
  }
}

/** The project file, or an empty table when the project has none. */
export const readProjectFile: ReadProject = (repoPath) => {
  const file = join(repoPath, PROJECT_FILE);
  return existsSync(file) ? readToml(file) : {};
};

function describe(issue: z.core.$ZodIssue): string {
  const key = issue.path.map(String).join(".");
  return `'${key}' ${issue.message}`;
}

function checkPick(table: unknown, own: Set<string>, other: Set<string>, where: string, otherFile: string): void {
  if (!isTable(table)) throw new ConfigError(`${where}: 'pick' must be a table`);
  for (const key of Object.keys(table)) {
    if (other.has(key)) throw new ConfigError(`${where}: 'pick.${key}' belongs in ${otherFile}, not here`);
    if (!own.has(key)) throw new ConfigError(`${where}: unknown key 'pick.${key}'`);
  }
}

function checkUserKeys(table: Table, allowed: Set<string>, where: string): void {
  for (const key of Object.keys(table)) {
    if (PROJECT_KEYS.has(key) && key !== "pick") {
      throw new ConfigError(`${where}: '${key}' is project policy; it belongs in the project's ${PROJECT_FILE}, not your personal file`);
    }
    if (!allowed.has(key)) throw new ConfigError(`${where}: unknown key '${key}'`);
  }
  if ("pick" in table) checkPick(table.pick, USER_PICK_KEYS, PROJECT_PICK_KEYS, where, `the project's ${PROJECT_FILE}`);
}

function checkProjectKeys(table: Table, where: string): void {
  for (const key of Object.keys(table)) {
    if (USER_KEYS.has(key) && key !== "pick") {
      throw new ConfigError(`${where} sets '${key}', which is personal; it belongs in your own harness.toml`);
    }
    if (!PROJECT_KEYS.has(key)) throw new ConfigError(`${where}: unknown key '${key}'`);
  }
  if ("pick" in table) checkPick(table.pick, PROJECT_PICK_KEYS, USER_PICK_KEYS, where, "your personal harness.toml");
}

/** Rules that span keys, or both files. Each failure names the key. */
function crossCheck(c: RepoConfig): string | null {
  if (c.ceiling < c.cap) return "'ceiling' must be at least cap";
  const hit = c.args.filter((a) => (FORBIDDEN_ARGS as readonly string[]).includes(a.split("=", 1)[0]!));
  if (hit.length) return `'args' must be free of ${FORBIDDEN_ARGS.join(", ")} (dispatch sets them); found ${hit.join(", ")}`;
  if (c.auto_merge_authors.length && !c.review) return "'auto_merge_authors' needs a [repo.review] source";
  const seen = new Set<string>();
  for (const t of c.types) {
    const k = t.name.toLowerCase();
    if (seen.has(k)) return `'types' lists '${t.name}' twice`;
    seen.add(k);
  }
  if (c.pick.release_date_first && !c.pick.release_date_field) return "'pick.release_date_first' needs 'pick.release_date_field'";
  if (c.pick.agent) {
    if (!c.pick.ready_tag) return `'pick.agent' is on, but the project's ${PROJECT_FILE} sets no 'pick.ready_tag'`;
    if (!c.types.some((t) => t.not_ready)) return `'pick.agent' is on, but no type in the project's ${PROJECT_FILE} has a 'not_ready' stage`;
    if (!c.source.length) return "'pick.agent' is on, but the repo has no [[repo.source]] to promote from";
  }
  return null;
}

/** One file's half of `pick`, with that file's defaults filled in. */
function pickPart<S extends z.ZodType>(schema: S, value: unknown, where: string): z.infer<S> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new ConfigError(`${where}: ${describe({ ...issue, path: ["pick", ...issue.path] })}`);
  }
  return parsed.data;
}

function one(entry: unknown, defaults: Table, readProject: ReadProject, userPath: string): RepoConfig {
  if (!isTable(entry)) throw new ConfigError(`[[repo]] in ${userPath} must be a table`);
  for (const key of ["id", "path"]) {
    if (!entry[key]) throw new ConfigError(`[[repo]] in ${userPath} is missing required key: ${key}`);
  }
  const ident = String(entry.id);
  const where = `[[repo]] '${ident}'`;
  checkUserKeys(entry, USER_KEYS, where);

  const repoPath = String(entry.path);
  const projectFile = `${repoPath}/${PROJECT_FILE}`;
  const project = readProject(repoPath);
  checkProjectKeys(project, projectFile);

  const userPick = { ...(defaults.pick as Table | undefined), ...(entry.pick as Table | undefined) };
  const merged = {
    ...USER_DEFAULTS,
    ...PROJECT_DEFAULTS,
    ...defaults,
    ...project,
    ...entry,
    pick: { ...pickPart(ProjectPick, project.pick, projectFile), ...pickPart(UserPick, userPick, where) },
  };
  if (merged.review === undefined) delete (merged as Table).review;

  const parsed = RepoConfig.safeParse(merged);
  if (!parsed.success) throw new ConfigError(`${where}: ${describe(parsed.error.issues[0]!)}`);
  const problem = crossCheck(parsed.data);
  if (problem) throw new ConfigError(`${where}: ${problem}`);
  return parsed.data;
}

/** `load` for a personal file already read. `userPath` only names the file in errors. */
export function parse(doc: Table, userPath: string, readProject: ReadProject = readProjectFile): RepoConfig[] {
  const defaults = doc.defaults ?? {};
  if (!isTable(defaults)) throw new ConfigError(`[defaults] in ${userPath} must be a table`);
  checkUserKeys(defaults, DEFAULTS_KEYS, `[defaults] in ${userPath}`);
  for (const key of Object.keys(doc)) {
    if (key !== "defaults" && key !== "repo") throw new ConfigError(`${userPath}: unknown top-level key '${key}'`);
  }
  const entries = doc.repo;
  if (!Array.isArray(entries) || entries.length === 0) throw new ConfigError(`no [[repo]] entries in ${userPath}`);

  const out: RepoConfig[] = [];
  for (const entry of entries) {
    const repo = one(entry, defaults, readProject, userPath);
    if (out.some((r) => r.id === repo.id)) throw new ConfigError(`duplicate [[repo]] id '${repo.id}' in ${userPath}`);
    const twin = out.find((r) => samePath(r.path, repo.path));
    if (twin) throw new ConfigError(`[[repo]] '${repo.id}' and '${twin.id}' in ${userPath} have one checkout, ${repo.path}`);
    out.push(repo);
  }
  return out;
}

/** Loads the personal file and each repo's project file. */
export function load(userPath: string, readProject: ReadProject = readProjectFile): RepoConfig[] {
  return parse(readToml(userPath), userPath, readProject);
}

export function repoById(repos: RepoConfig[], id: string): RepoConfig {
  const hit = repos.find((r) => r.id === id);
  if (!hit) throw new ConfigError(`no [[repo]] with id '${id}'`);
  return hit;
}

/** One spelling per folder: links resolved, and on Windows one case and one slash. */
export function pathKey(p: string): string {
  let full = resolve(p);
  try {
    full = realpathSync.native(full);
  } catch {
    // a folder that does not exist yet keeps its resolved spelling
  }
  return process.platform === "win32" ? full.replace(/\//g, "\\").toLowerCase() : full;
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

function within(key: string, root: string): boolean {
  const rel = relative(root, key);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The repo whose checkout or worktree folder holds `p`. When folders nest the
 * deepest wins. A path in no repo is an error: falling back to another repo
 * would run that repo's work from the wrong place.
 */
export function repoAt(repos: RepoConfig[], p: string): RepoConfig {
  const key = pathKey(p);
  let best: { len: number; repo: RepoConfig } | null = null;
  for (const repo of repos) {
    for (const root of new Set([pathKey(repo.path), pathKey(join(repo.path, repo.worktree_root))])) {
      if (within(key, root) && (!best || root.length > best.len)) best = { len: root.length, repo };
    }
  }
  if (!best) {
    const known = repos.map((r) => `${r.id} at ${r.path}`).join(", ");
    throw new ConfigError(`${p} is in no repo in your harness.toml (${known}): run \`/agent-dev init\` in that checkout to add it`);
  }
  return best.repo;
}
