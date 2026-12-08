import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentDevBoard, AgentDevDecision, AgentDevRun, AgentDevSlot } from '../types'

const PANE = 'agent-dev'
const VERBS = '[start|stop|decisions|pause [reason]|resume|seats [work N] [review N]|seats reset|init [flags]|check-board [--item ID]]'
const MIN = 60 * 1000
// user.toml's default `loop_minutes`, for when `agent-dev start` cannot say.
const DEFAULT_MINUTES = 10
const TICK = 500
const STOP_REASON = 'stopped with /agent-dev stop'
const loop = atom({ plugin: 'agent-dev', key: 'loop' } as const, false)
const minutes = atom({ plugin: 'agent-dev', key: 'minutes' } as const, DEFAULT_MINUTES)
const work = atom({ plugin: 'agent-dev', key: 'work' } as const, null)
const status = atom({ plugin: 'agent-dev', key: 'status' } as const, '')
const decisions = atom({ plugin: 'agent-dev', key: 'decisions' } as const, [])
const board = atom({ plugin: 'agent-dev', key: 'board' } as const, null)

type Ran = Pick<AgentDevRun, 'exitCode' | 'stdout' | 'stderr'>

// Timer and in-flight flag are this environment's; a reload starts them over.
let timer: { cancel: () => void } | undefined
let busy = false
// The pane's ticker, its frame count (the pulse), the table's last mtime, and the board run
// in flight. Also this environment's; the next render starts the ticker again.
let ticker: { cancel: () => void } | undefined
let frame = 0
let mtime = 0
let loading = false

const firstLine = (text: string) => text.trim().split(/\r?\n/)[0] ?? ''
/** Words split at spaces, a double-quoted run one word without its quotes. */
const words = (text: string) => (text.match(/"[^"]*"|\S+/g) ?? []).map(w => w.replace(/^"(.*)"$/, '$1'))
const perMinutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`

/** agent-dev's checkout: the parent of this mod's real folder. `$.plugin.root` names the
 *  `~/.claude/skills` junction that setup makes, so resolve it first. */
async function pluginRoot($: EngineInterface): Promise<string> {
  const real = await $.fs.stat($.plugin.root, { resolve: true }).then(s => s.realPath, () => undefined)
  return (real ?? $.plugin.root).replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '')
}

/** `agent-dev <args>` from agent-dev's checkout; a timeout or spawn failure reads as exit 2. */
async function cli($: EngineInterface, args: string[], timeoutMs = 120_000): Promise<Ran> {
  try {
    return await $.process.run(['bun', 'src/cli.ts', ...args], { cwd: await pluginRoot($), timeoutMs })
  } catch (err) {
    return { exitCode: 2, stdout: '', stderr: String(err) }
  }
}

/** `agent-dev <verb>` for this session's repo: the one whose checkout holds the session's
 *  project root. bun runs from agent-dev's checkout, so the root goes as `--path`. */
async function mine($: EngineInterface, verb: string, rest: string[] = [], timeoutMs?: number): Promise<Ran> {
  return cli($, [verb, '--path', await $.session.root(), ...rest], timeoutMs)
}

function parseDecisions(stdout: string): AgentDevDecision[] {
  try {
    const rows: unknown = JSON.parse(stdout)
    if (!Array.isArray(rows)) return []
    return rows.map((r: Record<string, unknown>) => ({
      repo: String(r.repo ?? ''), id: String(r.id ?? ''), title: String(r.title ?? ''),
      url: String(r.url ?? ''), question: String(r.question ?? ''),
    }))
  } catch {
    return []
  }
}

async function showStatus($: EngineInterface) {
  const last = await read($, work)
  const on = (await read($, loop)) ? 'on' : 'off'
  const paused = /^PAUSED /m.test(await read($, status)) ? ' | paused' : ''
  $.ui.status(`agent-dev: loop ${on}${paused}${last ? ` | work exit ${last.exitCode} at ${last.at}` : ''}`)
}

/** `status` and `decisions`, both read-only. Resolves the pending decisions. */
async function refresh($: EngineInterface): Promise<AgentDevDecision[]> {
  const [st, dec] = await Promise.all([mine($, 'status'), mine($, 'decisions')])
  await update($, status, () => `${st.stdout}${st.stderr}`.trim())
  if (dec.exitCode === 2) {
    $.ui.toast(`agent-dev decisions failed: ${firstLine(dec.stderr) || 'exit 2'}`)
    return read($, decisions)
  }
  const list = dec.exitCode === 0 ? parseDecisions(dec.stdout) : []
  let rose = false
  await update($, decisions, before => {
    rose = list.length > before.length
    return list
  })
  if (rose) $.ui.toast(`agent-dev: ${list.length} decision${list.length === 1 ? '' : 's'} waiting on you`)
  return list
}

/** One firing: `work`, then refresh. A firing while one runs is skipped. */
async function fire($: EngineInterface) {
  if (busy) return
  busy = true
  try {
    // ponytail: `work` is killed at 10 minutes, the most $.process.run allows; a longer run
    // reads as exit 2 here. Move `work` to $.process.spawn if a run ever needs more.
    const r = await mine($, 'work', [], 600_000)
    const at = new Date(await $.clock.now()).toTimeString().slice(0, 5)
    await update($, work, () => ({ exitCode: r.exitCode, stdout: r.stdout.trim(), stderr: r.stderr.trim(), at }))
    if (r.exitCode === 2) $.ui.toast(`agent-dev work failed: ${firstLine(r.stderr) || 'exit 2'}`)
    await refresh($)
  } finally {
    busy = false
  }
  await showStatus($)
}

type Started = { repo: string; minutes: number } | { error: string }

/** `agent-dev start` for this session's repo. It records this herdr workspace as where the
 *  repo's new workers open, and names the repo and its `loop_minutes`. A failure (no repo holds
 *  the session's root, no herdr pane) is an error; an unreadable interval toasts and gives the
 *  default. A stderr note on success (another repo's workspace moved here) toasts. */
async function start($: EngineInterface): Promise<Started> {
  const r = await mine($, 'start', [], 30_000)
  if (r.exitCode !== 0) return { error: firstLine(r.stderr) || `exit ${r.exitCode}` }
  if (r.stderr.trim()) $.ui.toast(`agent-dev: ${firstLine(r.stderr)}`)
  let repo = ''
  let n: unknown
  try {
    const doc = JSON.parse(r.stdout)
    repo = String(doc.repo ?? '')
    n = doc.minutes
  } catch {
    n = undefined
  }
  if (Number.isInteger(n) && (n as number) >= 1) return { repo, minutes: n as number }
  $.ui.toast(`agent-dev: start printed no loop_minutes; work runs every ${perMinutes(DEFAULT_MINUTES)}`)
  return { repo, minutes: DEFAULT_MINUTES }
}

/** Stops this environment's timer and turns the loop off. */
async function halt($: EngineInterface) {
  timer?.cancel()
  timer = undefined
  await update($, loop, () => false)
}

/** Turns the loop on for this session's repo: `start`, then `work` at once and every
 *  `loop_minutes`. A `start` that fails turns the loop off, since every run would fail too.
 *  A /agent-dev stop that lands during `start` wins: no timer starts, and no work runs.
 *  `fireNow` is false on a reload, which keeps the loop with no extra firing. */
async function arm($: EngineInterface, fireNow: boolean): Promise<Started> {
  await update($, loop, () => true)
  const s = await start($)
  if ('error' in s) {
    await halt($)
    await showStatus($)
    return s
  }
  await update($, minutes, () => s.minutes)
  if (!(await read($, loop))) return { error: '/agent-dev stop came first' }
  timer?.cancel()
  timer = $.clock.every(s.minutes * MIN, () => void fire($))
  if (fireNow) void fire($)
  return s
}

function parseBoard(stdout: string): AgentDevBoard | undefined {
  try {
    const b = JSON.parse(stdout) as AgentDevBoard
    return typeof b?.table === 'string' && Array.isArray(b.repos) && Array.isArray(b.slots) ? b : undefined
  } catch {
    return undefined
  }
}

/** `board`, into the atom, which repaints the pane. A failed run keeps the last slots and
 *  shows why. */
async function loadBoard($: EngineInterface) {
  if (loading) return
  loading = true
  try {
    const r = await mine($, 'board', [], 30_000)
    const next = r.exitCode === 0 ? parseBoard(r.stdout) : undefined
    const error = firstLine(r.stderr) || (r.exitCode === 0 ? 'unreadable output' : `exit ${r.exitCode}`)
    await update($, board, before => next
      ?? { table: before?.table ?? '', repos: before?.repos ?? [], slots: before?.slots ?? [], error })
  } finally {
    loading = false
  }
}

/** The pane's ticker. Its render starts it; the first tick that finds the pane closed stops it. */
function watch($: EngineInterface) {
  if (!ticker) ticker = $.clock.every(TICK, () => void tick($))
}

async function tick($: EngineInterface) {
  const pane = (await $.ui.panes()).find(p => p.id === PANE)
  if (!pane) {
    // Closed: only /agent-dev opens it again, and that draws it, which starts a ticker.
    ticker?.cancel()
    ticker = undefined
    return
  }
  // A tab behind another: it may come back with no render, so keep ticking, but idle.
  if (!pane.isShown) return
  frame += 1
  const b = await read($, board)
  if (b?.slots.some(s => s.agentStatus === 'working')) $.ui.invalidate('ui.render')
  if (frame % 2 || !b?.table || loading) return
  // Stat only, never a read: on Windows an open handle can fail agent-dev's rename over it.
  const at = await $.fs.stat(b.table).then(s => s.mtimeMs, () => 0)
  if (at === mtime) return
  mtime = at
  await loadBoard($)
}

/** Enter on a block: herdr moves its focus to the slot's agent pane. */
async function focusAgent($: EngineInterface, s: AgentDevSlot) {
  if (!s.agent) {
    $.ui.toast(`agent-dev: ${s.repo} ${s.jobId} has no pane yet`)
    return
  }
  const r = await $.process.run(['herdr', 'agent', 'focus', s.agent], { timeoutMs: 10_000 })
    .catch(err => ({ exitCode: 2, stdout: '', stderr: String(err) }))
  if (r.exitCode !== 0) $.ui.toast(`agent-dev: focus ${s.agent} failed: ${firstLine(r.stderr) || `exit ${r.exitCode}`}`)
}

/** The size of this session's herdr pane when it is half its tab or less, so the agent-dev pane
 *  asks to fill it: the dock that wide, the inline block that tall. Else, or when herdr cannot
 *  say, undefined: the engine's own size. */
async function takeover($: EngineInterface): Promise<{ rows: number; columns: number } | undefined> {
  const id = await $.env.get('HERDR_PANE_ID')
  if (!id) return undefined
  const r = await $.process.run(['herdr', 'pane', 'layout', '--pane', id], { timeoutMs: 5_000 }).catch(() => undefined)
  try {
    const { area, panes } = JSON.parse(r?.stdout ?? '').result.layout
    const rect = panes.find((p: { pane_id: string }) => p.pane_id === id)?.rect
    return rect && rect.width * rect.height * 2 <= area.width * area.height
      ? { rows: rect.height, columns: rect.width }
      : undefined
  } catch {
    return undefined
  }
}

/** A block's border: red when stuck, a pulse while working, yellow on a decision, else dim. */
function edge(s: AgentDevSlot) {
  if (s.stuck) return { borderColor: 'red' }
  if (s.agentStatus === 'working') return { borderColor: 'claude', borderDimColor: frame % 2 === 1 }
  if (s.outcome === 'needs-decision') return { borderColor: 'warning' }
  return { borderDimColor: true }
}

function stateLine(s: AgentDevSlot): string {
  const at = `${s.agentStatus || s.phase}${s.since ? ` since ${s.since}` : ''}`
  return [at, s.pr ? `PR #${s.pr}` : '', s.outcome === 'working' ? '' : s.outcome].filter(Boolean).join('  ')
}

const GATE: Record<string, string> = {
  'waiting-copilot': 'waiting on Copilot',
  'waiting-human': 'waiting on a person',
  'waiting-checks': 'waiting on checks',
  'rule-blocked': 'a branch rule blocks the merge',
}

/** What the merge gate waits on, for a PR that waits; '' otherwise. */
function gateLine(s: AgentDevSlot): string {
  const what = s.gate ? GATE[s.gate] : undefined
  if (!what) return ''
  return `gate: ${what}${s.gate === 'waiting-copilot' && s.gateMinutes ? ` (${s.gateMinutes}m)` : ''}`
}

function stuckLine(s: AgentDevSlot): string {
  if (s.stuck === 'lost') return `LOST: work may be in ${s.worktree || '?'}`
  if (s.stuck === 'stalled') return `STALLED: idle since ${s.since || '?'}`
  return `BLOCKED: ${s.note || 'waiting on you in its pane'}`
}

/** `agent-dev answer` for one decision: whether it went through, and the line to show. */
async function post($: EngineInterface, d: AgentDevDecision, text: string): Promise<{ ok: boolean; line: string }> {
  const r = await cli($, ['answer', d.repo, d.id, text])
  return r.exitCode === 0
    ? { ok: true, line: firstLine(r.stdout) }
    : { ok: false, line: `agent-dev answer failed: ${firstLine(r.stderr) || `exit ${r.exitCode}`}` }
}

async function answer($: EngineInterface, d: AgentDevDecision, text: string) {
  if (!text.trim()) return
  $.ui.toast((await post($, d, text.trim())).line)
  await refresh($)
}

const SKIP = 'Skip this one'
const STOP = 'Stop asking'

/** The dialog's question: the item, its link, and the worker's question. A board item tagged
 *  by hand has no question text; its question is on the item. */
const asking = (d: AgentDevDecision) =>
  `${d.title || '(no title)'} (${d.repo} #${d.id})\n${d.url}\n${d.question || 'The question is on the item.'}`

/** `/agent-dev decisions`: every repo's pending decisions, oldest first, one dialog at a time.
 *  The answer is the text typed under the dialog's Other. Skip leaves that decision pending;
 *  Stop, or closing the dialog, ends the round. Every repo, so it works in any session. */
async function askDecisions($: EngineInterface): Promise<string> {
  const dec = await cli($, ['decisions'])
  if (dec.exitCode === 1) return 'agent-dev: no decisions pending'
  if (dec.exitCode !== 0) return `agent-dev decisions failed: ${firstLine(dec.stderr) || `exit ${dec.exitCode}`}`
  const list = parseDecisions(dec.stdout)
  if (list.length === 0) return 'agent-dev: no decisions pending'
  const lines: string[] = []
  let answered = 0
  for (const d of list) {
    const reply = await $.ui.ask(asking(d), { options: [SKIP, STOP], header: `#${d.id}`.slice(0, 12) })
      .catch(() => STOP)
    if (reply === STOP) break
    if (reply === SKIP || !reply.trim()) {
      lines.push(`skipped ${d.repo} #${d.id}`)
      continue
    }
    const r = await post($, d, reply.trim())
    if (r.ok) answered += 1
    lines.push(r.line)
  }
  // The pane lists this session's repo only; catch it up when it is open.
  if (answered && (await $.ui.panes()).some(p => p.id === PANE)) await refresh($)
  const left = list.length - answered
  lines.push(`agent-dev: ${answered} answered, ${left} still pending`)
  return lines.join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'agent-dev',
      description: 'agent-dev: open the dashboard; start: work the board now and every loop_minutes (default 10); stop: start nothing new, running workers finish their item; '
        + 'pause or resume new claims for this repo; show or set its work and review seats (0 = off); '
        + 'init: add this repo to user.toml and write it a starter .agent-dev.toml; '
        + 'check-board: ask the board, changing nothing, whether a claim and a close would be accepted; '
        + 'decisions: ask each pending decision in turn',
      argumentHint: VERBS,
    })
    if (await read($, loop)) {
      // A reload: keep the loop, no extra firing; never wait on the cli. A failure turns it off.
      void arm($, false).then(s => {
        if ('error' in s) $.ui.toast(`agent-dev: loop off: ${s.error}`)
      })
    }
    return next(e)
  })

  on('command.run', { command: 'agent-dev' }, async ($, e) => {
    const [verb = '', ...rest] = (e.args ?? '').trim().split(/\s+/)   // a plugin's `$.command.run` may leave args out
    const usage = { text: `usage: /agent-dev ${VERBS}` }
    if (rest.length && !['pause', 'seats', 'init', 'check-board'].includes(verb)) return usage
    switch (verb) {
      case 'decisions':
        return { text: await askDecisions($) }
      case '': {
        await $.ui.open({ id: PANE, title: 'agent-dev', focus: true, ...(await takeover($)) })
        const [list] = await Promise.all([refresh($), loadBoard($)])
        await showStatus($)
        return { text: `agent-dev: ${list.length} decision${list.length === 1 ? '' : 's'} pending` }
      }
      case 'start': {
        // Undoes stop: new claims and reviews again, then the timer. resume's exit 1 is "not paused".
        const r = await mine($, 'resume')
        if (r.exitCode > 1) return { text: `agent-dev: loop not started: ${firstLine(r.stderr) || `resume exit ${r.exitCode}`}` }
        const s = await arm($, true)
        if ('error' in s) return { text: `agent-dev: loop not started: ${s.error}` }
        return { text: `agent-dev: loop on for ${s.repo || 'this repo'}; work runs now and every ${perMinutes(s.minutes)}` }
      }
      case 'stop': {
        // The timer alone is not enough: a worker that finishes starts `work` from herdr's events.
        // Paused, nothing new starts; running workers finish their current item.
        await halt($)
        const r = await mine($, 'pause', [STOP_REASON])
        await refresh($)
        await showStatus($)
        return { text: r.exitCode === 0 || r.exitCode === 1
          ? 'agent-dev: stopped. No new items or reviews start; running workers finish their current item. /agent-dev start resumes'
          : `agent-dev: loop off, but pause failed, so a finishing worker can still start new work: ${firstLine(r.stderr) || `exit ${r.exitCode}`}` }
      }
      case 'pause':
      case 'resume': {
        // The reason is one argv element, so its words cannot become flags such as --repo.
        const r = await mine($, verb, rest.length ? [rest.join(' ')] : [])
        await refresh($)
        await showStatus($)
        // resume's exit 1 ("<repo> not paused") is an answer: show it like exit 0.
        return { text: r.exitCode === 0 || r.exitCode === 1
          ? firstLine(r.stdout)
          : `agent-dev ${verb} failed: ${firstLine(r.stderr) || `exit ${r.exitCode}`}` }
      }
      case 'seats': {
        // Each word is its own argv element; `agent-dev seats` checks them.
        const r = await mine($, 'seats', rest)
        await refresh($)
        await showStatus($)
        return { text: r.exitCode === 0
          ? r.stdout.trim()
          : `agent-dev seats failed: ${firstLine(r.stderr) || `exit ${r.exitCode}`}` }
      }
      case 'init': {
        // bun runs from agent-dev's checkout, so the repo is the session's project root. A quoted
        // run stays one argument: an Azure DevOps project name can hold spaces.
        const r = await cli($, ['init', '--path', await $.session.root(), ...words(e.args ?? '').slice(1)])
        await refresh($)
        await showStatus($)
        // Exit 1 ("pull it": origin has the repo's .agent-dev.toml) is an answer: show it like exit 0.
        return { text: r.exitCode === 0 || r.exitCode === 1
          ? r.stdout.trim()
          : `agent-dev init failed: ${firstLine(r.stderr) || `exit ${r.exitCode}`}` }
      }
      case 'check-board': {
        // Reads the board only; exit 1 means it refused a move, and the lines say which.
        const r = await mine($, 'check-board', rest)
        return { text: r.exitCode === 0 || r.exitCode === 1
          ? `${r.stdout}${r.stderr}`.trim()
          : `agent-dev check-board failed: ${firstLine(r.stderr) || `exit ${r.exitCode}`}` }
      }
      default:
        return usage
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    watch($)
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const Input = 'Input' in ui ? ui.Input : undefined
    const last = await read($, work)
    const report = await read($, status)
    const pending = await read($, decisions)
    const view = await read($, board)
    const every = await read($, minutes)
    // Arrows and Tab move the pane's focus ring over the blocks; it starts on the first stuck one.
    const firstStuck = view?.slots.find(s => s.stuck)?.key

    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Loop {(await read($, loop)) ? `on: work every ${perMinutes(every)}` : 'off: /agent-dev start'}</Text>
        {!view && <Text dimColor>No board yet: /agent-dev loads it.</Text>}
        {view?.error && <Text color="red">board failed: {view.error}. /agent-dev tries again.</Text>}
        {view?.repos.map(r => (
          <Box flexDirection="column">
            <Text bold>{r.line}</Text>
            <Box flexDirection="row" flexWrap="wrap" gap={1}>
              {view.slots.filter(s => s.repo === r.id).length === 0 && <Text dimColor>no sessions</Text>}
              {view.slots.filter(s => s.repo === r.id).map(s => (
                <Box key={`${s.key}:box`} borderStyle="classic" {...edge(s)} flexDirection="column" width={36} paddingX={1}>
                  <Button
                    key={s.key}
                    plain
                    label={`[${s.index}] ${s.repo} ${s.kind === 'review' ? 'review ' : ''}#${s.jobId}`}
                    {...(s.key === firstStuck ? { autoFocus: true as const } : {})}
                    onPress={() => focusAgent($, s)}
                  />
                  <Text wrap="truncate-end">{s.title || '(no title)'}</Text>
                  <Text dimColor wrap="truncate-end">{stateLine(s)}</Text>
                  {gateLine(s) && <Text color="warning" wrap="truncate-end">{gateLine(s)}</Text>}
                  {s.stuck && <Text color="red" bold wrap="truncate-end">{stuckLine(s)}</Text>}
                </Box>
              ))}
            </Box>
          </Box>
        ))}
        <Box flexDirection="column">
          <Text bold>Decisions</Text>
          {pending.length === 0 && <Text dimColor>none</Text>}
          {pending.map(d => (
            <Box flexDirection="column">
              <Text>{d.title}</Text>
              <Text dimColor>{d.url}</Text>
              <Text>{d.question || '(no question text)'}</Text>
              {Input && (
                <Input
                  key={`answer:${d.repo}:${d.id}`}
                  placeholder="answer"
                  submitLabel="answer"
                  onSubmit={text => answer($, d, text)}
                />
              )}
            </Box>
          ))}
        </Box>
        {last && (
          <Box flexDirection="column">
            <Text>Last work at {last.at}, exit {last.exitCode}: {last.stdout || '(no output)'}</Text>
            {last.exitCode === 2 && last.stderr && <Text color="red">{last.stderr}</Text>}
          </Box>
        )}
        <Box flexDirection="column">
          <Text bold>Report</Text>
          <Text>{report || 'No status yet: /agent-dev refreshes it.'}</Text>
        </Box>
      </Box>
    )
  })
}
