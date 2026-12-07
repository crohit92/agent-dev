/** One `agent-dev` run as the pane shows it; `at` is the local HH:MM it ended. */
export type AgentDevRun = { exitCode: number; stdout: string; stderr: string; at: string }

/** One entry of `agent-dev decisions`. */
export type AgentDevDecision = { repo: string; id: string; title: string; url: string; question: string }

/** One slot of `agent-dev board`. `since` is the local HH:MM of herdr's last status. */
export type AgentDevSlot = {
  key: string; index: number; repo: string; kind: string; jobId: string; title: string
  agent: string; pr: number | null; phase: string; worktree: string; agentStatus: string
  since: string; outcome: string; note: string; stuck: '' | 'lost' | 'stalled' | 'blocked'
  /** The merge gate's last word on the slot's PR, and minutes waited on Copilot. */
  gate?: string; gateMinutes?: number
}

/** `agent-dev board`: the path of slots.json, each repo's header line, and its slots.
 *  `error` is the first stderr line of a failed run; the slots are then the last good ones. */
export type AgentDevBoard = {
  table: string; repos: { id: string; line: string }[]; slots: AgentDevSlot[]; error?: string
}

declare module 'claude-code' {
  interface PluginState {
    'agent-dev': {
      loop: boolean
      minutes: number
      work: AgentDevRun | null
      status: string
      decisions: AgentDevDecision[]
      board: AgentDevBoard | null
    }
  }
}
