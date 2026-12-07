// Board kind -> adapter. "ado" now; a GitHub board is one more line here later.
import type { Source } from "../config/schema.ts";
import { AdoBoard } from "./ado.ts";
import type { BoardSource } from "./types.ts";

const boards: Record<string, BoardSource> = { ado: new AdoBoard() };

export function boardFor(src: Pick<Source, "kind">): BoardSource {
  const b = boards[src.kind];
  if (!b) throw new Error(`no board adapter for '${src.kind}'`);
  return b;
}
