// The hooks' real collaborators. Each one is resolved from the slot file and
// the folders it names, so a hook works in a worker's session where herdr's
// variables are unset.

import { join } from "node:path";
import { boardFor } from "../boards/registry.ts";
import { load, repoById } from "../config/load.ts";
import type { Source } from "../config/schema.ts";
import { userConfigPath } from "../dirs.ts";
import { GitHubPrs } from "../prs/github.ts";
import { mergeCheck } from "../prs/merge-gate.ts";
import { State } from "../state/slots.ts";
import { HerdrTerminal } from "../terminal/herdr.ts";
import { agentDevArgv, detached } from "../util/detached.ts";
import { gitOut } from "../util/git.ts";
import type { HookDeps, SlotDoc } from "./index.ts";

export function realHookDeps(): HookDeps {
  const prs = new GitHubPrs();
  const state = (doc: SlotDoc) => new State(doc.stateDir);
  return {
    async mergeCheck(doc, pr) {
      const repo = repoById(load(await userConfigPath()), doc.repo);
      return mergeCheck(repo, pr, prs);
    },
    async setPr(doc, pr) {
      await state(doc).table().setPr(doc.index, pr);
    },
    async renamePane(doc, label) {
      const slot = await state(doc).table().findByJob(doc.repo, doc.jobId, doc.kind);
      if (slot?.paneId) await new HerdrTerminal().renamePane(slot.paneId, label);
    },
    async sweep(doc) {
      // From the state folder, never the worktree: Windows will not remove a folder a live process runs in.
      detached(agentDevArgv(["sweep"]), join(doc.stateDir, "sweep.log"), doc.stateDir);
    },
    async comment(doc, text) {
      const origin = doc.origin as Source;
      await boardFor(origin).comment(origin, doc.jobId, text);
    },
    prView: (repo, pr) => prs.view(repo, pr),
    viewer: () => prs.viewer(),
    git: (cwd, args) => gitOut(cwd, args),
  };
}
