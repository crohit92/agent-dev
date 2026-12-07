// `agent-dev doctor`: is this machine ready to run workers?
//
// Workers run behind guard-rail hooks that are themselves `bun` commands.
// Claude Code lets a tool call through when a hook cannot start, so a worker
// on a machine without Bun would run with no guard rails at all. That is why
// `init`, `start` and every dispatch run these checks first, and why a
// missing tool is a hard failure, not a warning.

import { existsSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { ConfigError, load, PROJECT_FILE } from "./config/load.ts";
import type { RepoConfig } from "./config/schema.ts";
import { userConfigPath } from "./dirs.ts";

export const TOOLS: ReadonlyArray<readonly [string, string]> = [
  ["git", "every worktree and branch"],
  ["gh", "pull requests, reviews and merges; run `gh auth login`"],
  ["az", "the Azure DevOps board; run `az login`"],
  ["herdr", "the panes every worker runs in"],
  ["claude", "Claude Code runs every worker"],
];

export interface Line {
  status: "ok" | "missing" | "warn";
  text: string;
}

export interface DoctorDeps {
  which: (name: string) => string | null;
  bunVersion: string;
  /** engines.bun from package.json, such as ">=1.3.0". */
  wantBun: string;
  /** The personal file's path, or a ConfigError when it cannot be found. */
  userPath: () => Promise<string>;
  load: (path: string) => RepoConfig[];
  exists: (path: string) => boolean;
  platform: string;
}

export const realDeps = (): DoctorDeps => ({
  which: (n) => Bun.which(n),
  bunVersion: Bun.version,
  wantBun: pkg.engines.bun,
  userPath: () => userConfigPath(),
  load: (p) => load(p),
  exists: existsSync,
  platform: process.platform,
});

function parts(v: string): number[] {
  return v.split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
}

/** True when `version` meets a ">=x.y.z" floor. Any other form is not supported and fails. */
export function meets(version: string, floor: string): boolean {
  const m = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(floor.trim());
  if (!m) return false;
  const have = parts(version);
  const want = parts(m[1]!);
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0;
    const b = want[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export async function doctor(deps: DoctorDeps): Promise<Line[]> {
  const lines: Line[] = [];
  lines.push(
    meets(deps.bunVersion, deps.wantBun)
      ? { status: "ok", text: `bun ${deps.bunVersion}` }
      : { status: "missing", text: `bun ${deps.wantBun}: this is ${deps.bunVersion}; install it with \`winget install Oven-sh.Bun\`` },
  );
  // herdr's actions and events, and the dashboard, start `bun` by name with no shell.
  // On Windows that finds only an .exe: npm's bun.cmd wrapper cannot be started that way.
  const onPath = deps.which("bun");
  if (!onPath) lines.push({ status: "missing", text: "bun is not on PATH; install it with `winget install Oven-sh.Bun`" });
  else if (deps.platform === "win32" && !onPath.toLowerCase().endsWith(".exe")) {
    lines.push({ status: "missing", text: `bun on PATH is ${onPath}, a wrapper herdr cannot start; install bun.exe with \`winget install Oven-sh.Bun\`` });
  } else lines.push({ status: "ok", text: `bun on PATH ${onPath}` });
  for (const [exe, why] of TOOLS) {
    const found = deps.which(exe);
    lines.push(found ? { status: "ok", text: `${exe} ${found}` } : { status: "missing", text: `${exe}: ${why}` });
  }

  let path: string;
  try {
    path = await deps.userPath();
  } catch (err) {
    lines.push({ status: "missing", text: `personal config: ${(err as Error).message}` });
    return lines;
  }
  if (!deps.exists(path)) {
    lines.push({ status: "missing", text: `personal config ${path}: copy examples/harness.example.toml there` });
    return lines;
  }
  let repos: RepoConfig[];
  try {
    repos = deps.load(path);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    lines.push({ status: "missing", text: `config: ${err.message}` });
    return lines;
  }
  lines.push({ status: "ok", text: `config ${path}: ${repos.length} repo(s)` });
  for (const r of repos) {
    if (!deps.exists(join(r.path, PROJECT_FILE))) {
      lines.push({ status: "warn", text: `${r.id}: no ${PROJECT_FILE} in ${r.path}, so no work item type is worked` });
    } else if (!r.types.length) {
      lines.push({ status: "warn", text: `${r.id}: ${PROJECT_FILE} lists no [[types]], so nothing is worked` });
    } else {
      lines.push({ status: "ok", text: `${r.id}: works ${r.types.map((t) => t.name).join(", ")}` });
    }
    if (!r.source.length) lines.push({ status: "warn", text: `${r.id}: no [[repo.source]], so no board is read` });
  }
  return lines;
}

/** 0 ready, 1 something is missing. Warnings alone still pass. */
export async function cmdDoctor(argv: string[], deps: DoctorDeps = realDeps()): Promise<number> {
  if (argv.length) {
    console.error("usage: agent-dev doctor");
    return 2;
  }
  const lines = await doctor(deps);
  for (const l of lines) console.log(`${l.status.padEnd(8)} ${l.text}`);
  return lines.some((l) => l.status === "missing") ? 1 : 0;
}
