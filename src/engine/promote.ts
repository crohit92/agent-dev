// The promoting agent (build step 8). Until then it adds no step to a work run.
import type { RepoConfig } from "../config/schema.ts";
import type { Env } from "./env.ts";
import type { WorkHooks } from "./lifecycle.ts";

export function promoteHooks(_env: Env, _repo: RepoConfig): WorkHooks {
  return {};
}
