// A real, checked RepoConfig for tests, built through the config loader.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../../src/config/load.ts";
import type { RepoConfig, Source } from "../../src/config/schema.ts";

export const SRC: Source = { kind: "ado", org: "https://dev.azure.com/org", project: "Proj", tag: "fusion" };

const FUSION = readFileSync(join(import.meta.dir, "..", "fixtures", "fusion.agent-dev.toml"), "utf8");

/** fusion's project file, with `projectExtra` TOML prepended and `user` keys added to the [[repo]]. */
export function repoConfig(opts: { user?: string; project?: string; pick?: string } = {}): RepoConfig {
  const user = `
[[repo]]
id = "r"
path = "C:/repos/r"
${opts.user ?? ""}
  [[repo.source]]
  kind = "ado"
  org = "${SRC.org}"
  project = "${SRC.project}"
  tag = "${SRC.tag}"
  [repo.review]
  kind = "github"
  repo = "o/r"
${opts.pick ? `  [repo.pick]\n${opts.pick}` : ""}
`;
  const project = (opts.project ?? "") + "\n" + FUSION;
  return parse(Bun.TOML.parse(user) as Record<string, unknown>, "harness.toml", () =>
    Bun.TOML.parse(project) as Record<string, unknown>,
  )[0]!;
}
