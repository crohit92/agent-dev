// `check-board [--repo ID] [--item ID]`: before any worker starts, ask the
// board whether agent-dev's claim and close would be accepted, writing
// nothing. Each refusal names the field the board wants, so the project file
// can be fixed before the first real claim fails. 0 all accepted, 1 a move
// was refused, 2 the board could not be read.

import type { Job } from "../boards/types.ts";
import type { RepoConfig } from "../config/schema.ts";
import { RunError } from "../util/run.ts";
import type { Env } from "./env.ts";

export async function cmdCheckBoard(env: Env, repos: RepoConfig[], argv: string[]): Promise<number> {
  let item: string | undefined;
  if (argv.length === 2 && argv[0] === "--item" && /^\d+$/.test(argv[1]!)) item = argv[1];
  else if (argv.length) {
    env.log("usage: agent-dev check-board [--repo ID] [--item ID]");
    return 2;
  }
  let refused = false;
  try {
    for (const repo of repos) {
      for (const src of repo.source) {
        const board = env.boardFor(src);
        const say = (type: string, id: string, r: { claim: string | null; close: string | null }) => {
          const word = (x: string | null) => (x === null ? "ok" : `REFUSED (${x})`);
          if (r.claim !== null || r.close !== null) refused = true;
          env.say(`${repo.id}: ${type} ${board.itemRef(id)}: claim ${word(r.claim)}, close ${word(r.close)}`);
        };
        if (item) {
          const r = await board.checkMoves(repo, src, item);
          say(r.type, item, r);
          continue;
        }
        const ready = await board.fetchReady(repo, src);
        for (const t of repo.types) {
          const one: Job | undefined = ready.find((j) => j.type === t.name);
          if (!one) {
            env.say(`${repo.id}: ${t.name}: no ready item to check; pass --item ID`);
            continue;
          }
          say(t.name, one.id, await board.checkMoves(repo, src, one.id));
        }
      }
    }
  } catch (err) {
    if (!(err instanceof RunError) && !(err instanceof Error)) throw err;
    env.log(`check-board could not read the board: ${(err as Error).message}`);
    return 2;
  }
  return refused ? 1 : 0;
}
