// Which repos a command acts on. `--repo ID` names one; `--path DIR` names the
// repo whose checkout or worktrees hold DIR (how the dashboard names the
// session's repo); neither means every repo.
import { ConfigError, repoAt, repoById } from "./load.ts";
import type { RepoConfig } from "./schema.ts";

function take(rest: string[], flag: string, what: string): string | undefined {
  const at = rest.indexOf(flag);
  if (at < 0) return undefined;
  if (at + 1 >= rest.length) throw new ConfigError(`${flag} needs ${what}`);
  const value = rest[at + 1]!;
  rest.splice(at, 2);
  return value;
}

export function selectRepos(repos: RepoConfig[], argv: string[]): { repos: RepoConfig[]; rest: string[] } {
  const rest = [...argv];
  const id = take(rest, "--repo", "a repo id");
  const path = take(rest, "--path", "a folder");
  if (id !== undefined && path !== undefined) throw new ConfigError("pass --repo or --path, not both");
  if (id !== undefined) return { repos: [repoById(repos, id)], rest };
  if (path !== undefined) return { repos: [repoAt(repos, path)], rest };
  return { repos, rest };
}
