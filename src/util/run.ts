// Every external program agent-dev runs (az, gh, git, herdr, a repo's own
// scripts) goes through here, so each one gets the same rules:
//   * an argument array, never a shell;
//   * stdin closed, stdout and stderr read as UTF-8;
//   * a time limit, after which the process is killed;
//   * on Windows, az's own python started directly (see `launcher`).

import { existsSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

export const PROVIDER_TIMEOUT_MS = 60_000; // az and gh can stall on a network blip
export const GIT_TIMEOUT_MS = 120_000;

/** The program could not be run at all: not installed, timed out, or refused to start. */
export class RunError extends Error {
  override name = "RunError";
}

/** The program ran and exited non-zero. */
export class CommandFailed extends RunError {
  override name = "CommandFailed";
  constructor(
    message: string,
    readonly code: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  /** How many leading arguments name "the command" in an error message. */
  label?: number;
}

/** Runs a program and returns its exit code and output. A non-zero exit is not an error here. */
export type Runner = (argv: string[], opts?: RunOptions) => Promise<RunResult>;

const launchers = new Map<string, string[]>();

/**
 * How to start `name`: by that name, except the Azure CLI on Windows.
 *
 * There `az` is az.cmd, and a .cmd runs under cmd.exe, which splits an
 * argument at `&` and re-reads quotes, so a URL's query string or a JSON
 * body arrives broken. The shim only runs `..\python.exe -IBm azure.cli`,
 * so agent-dev runs that python itself and every argument arrives as built.
 * `-X utf8` makes az print UTF-8 rather than the console code page.
 */
export function launcher(name: string, which: (n: string) => string | null = Bun.which): string[] {
  const cache = which === Bun.which;
  const cached = cache ? launchers.get(name) : undefined;
  if (cached) return cached;
  let out = [name];
  const found = which(name);
  if (found) {
    const ext = extname(found).toLowerCase();
    const python = join(dirname(dirname(found)), "python.exe");
    if (basename(found, extname(found)).toLowerCase() === "az" && (ext === ".cmd" || ext === ".bat") && existsSync(python)) {
      out = [python, "-X", "utf8", "-IBm", "azure.cli"];
    } else {
      out = [found];
    }
  }
  if (cache) launchers.set(name, out);
  return out;
}

function label(argv: string[], n: number): string {
  return argv.slice(0, n).join(" ");
}

export const run: Runner = async (argv, opts = {}) => {
  const [head, ...rest] = argv;
  if (!head) throw new RunError("run: empty command");
  const timeoutMs = opts.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  const name = label(argv, opts.label ?? 2);
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([...launcher(head), ...rest], {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : undefined,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/ENOENT|not found|no such file/i.test(msg)) throw new RunError(`${head} is not on PATH`);
    throw new RunError(`could not run ${head}: ${msg}`);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new RunError(`${name} timed out after ${timeoutMs / 1000}s`);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

/** Runs a program and returns its stdout, or throws CommandFailed naming the command. */
export async function runOk(argv: string[], opts: RunOptions = {}, runner: Runner = run): Promise<string> {
  const res = await runner(argv, opts);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new CommandFailed(`${label(argv, opts.label ?? 3)} exited ${res.code}: ${detail}`, res.code, res.stdout, res.stderr);
  }
  return res.stdout;
}

/** Runs a program and parses the JSON it prints. */
export async function runJson(argv: string[], opts: RunOptions = {}, runner: Runner = run): Promise<unknown> {
  const out = await runOk(argv, { label: 2, ...opts }, runner);
  try {
    return JSON.parse(out);
  } catch {
    throw new RunError(`${argv[0]} returned non-JSON: ${out.slice(0, 200).replace(/\n/g, " ")}`);
  }
}
