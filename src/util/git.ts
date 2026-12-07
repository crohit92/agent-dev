// git from a folder: its stdout, or null when git failed or could not run.
import { GIT_TIMEOUT_MS, run, type Runner } from "./run.ts";

export async function gitOut(cwd: string, args: string[], runner: Runner = run): Promise<string | null> {
  try {
    const res = await runner(["git", ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS });
    return res.code === 0 ? res.stdout : null;
  } catch {
    return null;
  }
}
