import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

type Call = { argv: readonly string[]; init?: { cwd?: string; timeoutMs?: number } }
type World = {
  workMs?: number; workExit?: number; decisions?: string; realPath?: string; board?: ReturnType<typeof board>
  minutes?: number; startMs?: number                            // `start`'s loop_minutes, and how long it takes
  exit?: Record<string, number>; out?: Record<string, string>   // per verb, read on every call
  err?: Record<string, string>                                  // per verb; unset, exit 2 gets a stock line
  env?: Record<string, string>; layout?: string                 // `herdr pane layout` stdout; unset, it fails
}

const MIN = 60_000
const PANE = {
  title: 'agent-dev', isFocused: true, bodyColumns: 80, placement: 'dock' as const,
  scroll: { offset: 0, bodyRows: 40 }, view: {},
}
const DECISION = { repo: 'web', id: '42', title: 'Pick a colour', url: 'https://example.invalid/42',
                   question: 'red or blue?', agent: 'web-42', askedAt: '', source: 'outcome' }
const TABLE = 'C:\\state\\slots.json'
const ROOT = 'C:\\repos\\widgets'                                // the session's project root
const slot = (over: Record<string, unknown> = {}) => ({
  key: 'slot:0:540', index: 0, repo: 'web', kind: 'issue', jobId: '540', title: 'Fix the login redirect',
  agent: 'web-540', pr: null, phase: 'active', worktree: 'C:/w/540', agentStatus: 'working', since: '12:04',
  outcome: '', note: '', stuck: '', ...over,
})
const board = (slots: unknown[]) => ({
  table: TABLE, repos: [{ id: 'web', line: 'web: active 1/2  total 3/8  reviews 0/1' }], slots,
})

/** Everything beneath the plugin: a mocked clock, agent-dev's cli, herdr, the slot table's
 *  mtime, and the UI calls it makes. `state` changes what later calls see. */
function world(on: On, opts: World = {}) {
  const clock = mock.clock(on)
  mock.env(on, opts.env ?? {})
  const calls: Call[] = []
  const opens: Record<string, unknown>[] = []
  const toasts: string[] = []
  const statuses: string[] = []
  const state = { board: opts.board ?? board([]), shown: true, listed: true, mtime: 1 }
  let invalidations = 0
  let tableStats = 0
  let panes = 0
  on('process.run', async ($, e) => {
    calls.push(e)
    if (e.argv[0] === 'herdr' && e.argv[1] === 'pane') {
      const exitCode = opts.layout === undefined ? 1 : 0
      return { value: { exitCode, stdout: opts.layout ?? '', stderr: exitCode ? 'no server' : '',
                        isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'herdr') {
      const exitCode = opts.exit?.focus ?? 0
      const stderr = exitCode ? `no agent named ${e.argv[3]}\nsecond line` : ''
      return { value: { exitCode, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const verb = e.argv[2] ?? ''
    if (verb === 'work' && opts.workMs) await clock.sleep(opts.workMs)
    if (verb === 'start' && opts.startMs) await clock.sleep(opts.startMs)
    const exitCode = opts.exit?.[verb]
      ?? (verb === 'work' ? (opts.workExit ?? 0) : verb === 'decisions' ? (opts.decisions ? 0 : 1) : 0)
    const stdout = opts.out?.[verb] ?? (verb === 'decisions' ? (opts.decisions ?? '[]')
      : verb === 'board' ? JSON.stringify(state.board)
      : verb === 'start' ? JSON.stringify({ repo: 'web', minutes: opts.minutes ?? 10, workspace: 'w1' })
      : verb === 'work' ? 'dispatched 1, prompted 0, swept 0, merged 0, failed 0' : `${verb} ok`)
    const stderr = opts.err?.[verb] ?? (exitCode === 2 ? `${verb}: something broke\nsecond line` : '')
    return { value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    statuses.push(e.text ?? '')
    return { value: undefined }
  })
  on('ui.open', ($, e) => {
    opens.push(e)
    return { value: { isPlaced: true as const } }
  })
  on('ui.panes', () => {
    panes += 1
    return { value: state.listed ? [{ id: 'agent-dev', title: 'agent-dev', isShown: state.shown, isFocused: true, isPlaced: true }] : [] }
  })
  on('ui.invalidate', ($, e, next) => {
    invalidations += 1
    return next(e)
  })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.root', () => ({ value: ROOT }))
  const stats: { path: string; resolve: boolean }[] = []
  on('fs.stat', ($, e, next) => {
    if (/[\\/]slots\.json$/.test(e.path)) {   // a C:\ path is relative off Windows, so the engine prefixes the mod's folder
      tableStats += 1
      return { value: { kind: 'file' as const, size: 0, mtimeMs: state.mtime, isLink: false, realPath: TABLE } }
    }
    if (!opts.realPath) return next(e)
    stats.push(e)
    return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: true, realPath: opts.realPath } }
  })
  return {
    clock, calls, toasts, statuses, stats, state, opens,
    works: () => calls.filter(c => c.argv[2] === 'work').length,
    boards: () => calls.filter(c => c.argv[2] === 'board').length,
    herdrs: () => calls.filter(c => c.argv[0] === 'herdr').map(c => c.argv),
    invalidations: () => invalidations,
    tableStats: () => tableStats,
    panes: () => panes,
  }
}

test('/agent-dev start runs work from the agent-dev checkout with the 10-minute ceiling', async ($, on) => {
  const w = world(on)
  expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text)
    .toBe('agent-dev: loop on for web; work runs now and every 10 minutes')
  await w.clock.settle()
  const call = w.calls.find(c => c.argv[2] === 'work')
  // The repo is the session's project root, whatever the herdr workspace's label.
  expect(call?.argv).toEqual(['bun', 'src/cli.ts', 'work', '--path', ROOT])
  expect(call?.init?.timeoutMs).toBe(600_000)
  expect(call?.init?.cwd).toMatch(/agent-dev[\\/]?$/)
  // `start` records this workspace for the repo before the first `work` can open a worker.
  const verbs = w.calls.map(c => c.argv[2])
  expect(w.calls.find(c => c.argv[2] === 'start')?.argv).toEqual(['bun', 'src/cli.ts', 'start', '--path', ROOT])
  expect(verbs.indexOf('start')).toBeLessThan(verbs.indexOf('work'))
  await w.clock.advance(10 * MIN)
  expect(w.works()).toBe(2)
  expect((await $.command.run({ command: 'agent-dev', args: 'stop' })).text)
    .toBe('agent-dev: stopped. No new items or reviews start; running workers finish their current item. /agent-dev start resumes')
  await w.clock.advance(10 * MIN)
  expect(w.works()).toBe(2)
})

test('/agent-dev stop pauses the repo too, so a worker that finishes starts nothing new', async ($, on) => {
  const w = world(on)
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()
  await $.command.run({ command: 'agent-dev', args: 'stop' })
  expect(w.calls.find(c => c.argv[2] === 'pause')?.argv)
    .toEqual(['bun', 'src/cli.ts', 'pause', '--path', ROOT, 'stopped with /agent-dev stop'])
  expect(w.statuses.at(-1)).toMatch(/^agent-dev: loop off/)
})

test('/agent-dev start resumes the repo before it starts the loop', async ($, on) => {
  const w = world(on, { exit: { resume: 1 } })   // 1: was not paused, which is fine
  expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text).toContain('loop on for web')
  await w.clock.settle()
  const verbs = w.calls.map(c => c.argv[2])
  expect(w.calls.find(c => c.argv[2] === 'resume')?.argv).toEqual(['bun', 'src/cli.ts', 'resume', '--path', ROOT])
  expect(verbs.indexOf('resume')).toBeLessThan(verbs.indexOf('start'))
  expect(verbs.indexOf('start')).toBeLessThan(verbs.indexOf('work'))
  await $.command.run({ command: 'agent-dev', args: 'stop' })
})

test('a /agent-dev start whose resume fails starts nothing and says why', async ($, on) => {
  const w = world(on, { exit: { resume: 2 } })
  expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text)
    .toBe('agent-dev: loop not started: resume: something broke')
  await w.clock.advance(30 * MIN)
  expect(w.works()).toBe(0)
  expect(w.calls.some(c => c.argv[2] === 'start')).toBe(false)
})

test('a /agent-dev stop whose pause fails turns the loop off and says new work can still start', async ($, on) => {
  const w = world(on, { exit: { pause: 2 } })
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()
  expect((await $.command.run({ command: 'agent-dev', args: 'stop' })).text)
    .toBe('agent-dev: loop off, but pause failed, so a finishing worker can still start new work: pause: something broke')
  await w.clock.advance(30 * MIN)
  expect(w.works()).toBe(1)
})

test('/agent-dev start refuses with start\'s reason when no repo holds the session\'s root', async ($, on) => {
  const w = world(on, { exit: { start: 2 } })
  expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text)
    .toBe('agent-dev: loop not started: start: something broke')
  await w.clock.settle()
  await w.clock.advance(30 * MIN)
  expect(w.works()).toBe(0)
  expect(w.statuses.at(-1)).toBe('agent-dev: loop off')
})

test('a failed /agent-dev start turns off a loop that was on', async ($, on) => {
  const opts: World = {}
  const w = world(on, opts)
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()
  opts.exit = { start: 2 }
  expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text).toContain('loop not started')
  await w.clock.advance(30 * MIN)
  expect(w.works()).toBe(1)
})

test('a note from start, such as a workspace moved from another repo, toasts', async ($, on) => {
  const w = world(on, { err: { start: "herdr workspace w1 was api's; api claims nothing new\n" } })
  expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text).toContain('loop on for web')
  expect(w.toasts).toContain("agent-dev: herdr workspace w1 was api's; api claims nothing new")
  await w.clock.settle()
  await $.command.run({ command: 'agent-dev', args: 'stop' })
})

test('the repo\'s loop_minutes sets the cadence', async ($, on) => {
  const w = world(on, { minutes: 5 })
  expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text)
    .toBe('agent-dev: loop on for web; work runs now and every 5 minutes')
  await w.clock.settle()
  await w.clock.advance(5 * MIN)
  expect(w.works()).toBe(2)
  await w.clock.advance(4 * MIN)
  expect(w.works()).toBe(2)
  await w.clock.advance(1 * MIN)
  expect(w.works()).toBe(3)
  await $.command.run({ command: 'agent-dev', args: 'stop' })
})

for (const [name, opts] of [
  ['not JSON', { out: { start: 'not json' } }],
  ['zero', { minutes: 0 }],
] satisfies [string, World][]) {
  test(`a start whose loop_minutes is unreadable (${name}) toasts and falls back to 10 minutes`, async ($, on) => {
    const w = world(on, opts)
    expect((await $.command.run({ command: 'agent-dev', args: 'start' })).text).toContain('every 10 minutes')
    expect(w.toasts).toContain('agent-dev: start printed no loop_minutes; work runs every 10 minutes')
    await w.clock.settle()
    await w.clock.advance(10 * MIN)
    expect(w.works()).toBe(2)
    await $.command.run({ command: 'agent-dev', args: 'stop' })
  })
}

test('a /agent-dev stop during start starts no timer and runs no work', async ($, on) => {
  const w = world(on, { startMs: 1000 })
  const started = $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()                   // start still waits
  await $.command.run({ command: 'agent-dev', args: 'stop' })
  await w.clock.advance(1000)
  expect((await started).text).toBe('agent-dev: loop not started: /agent-dev stop came first')
  await w.clock.advance(30 * MIN)
  expect(w.works()).toBe(0)
})

test('the pane names the loop\'s minutes', async ($, on) => {
  const w = world(on, { minutes: 1 })
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()
  await $.command.run({ command: 'agent-dev' })
  const ui = await mountPane($)
  expect(await ui.find({ type: 'Text', text: /^Loop on: work every 1 minute$/ })).toBeDefined()
  await $.command.run({ command: 'agent-dev', args: 'stop' })
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /^Loop off: \/agent-dev start$/ })).toBeDefined()
})

test('a mod reached through a link runs agent-dev from its real folder', async ($, on) => {
  // setup junctions the mod into ~/.claude/skills; $.plugin.root names the link.
  const w = world(on, { realPath: 'C:\\checkout\\tools\\agent-dev\\mod' })
  await $.command.run({ command: 'agent-dev' })
  expect(w.stats.some(s => s.resolve && /mod[\\/]?$/.test(s.path))).toBe(true)
  // status, decisions, board
  expect(w.calls.map(c => c.init?.cwd)).toEqual(Array(3).fill('C:\\checkout\\tools\\agent-dev'))
})

test('a firing while work still runs is skipped', async ($, on) => {
  const w = world(on, { workMs: 11 * MIN })
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.advance(10 * MIN)          // the tick lands while the first work runs
  expect(w.works()).toBe(1)
  await w.clock.advance(10 * MIN)          // the first ended at 11 minutes; this tick fires
  expect(w.works()).toBe(2)
  await $.command.run({ command: 'agent-dev', args: 'stop' })
  await w.clock.advance(11 * MIN)
})

test('work exit 2 toasts its first stderr line', async ($, on) => {
  const w = world(on, { workExit: 2 })
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()
  expect(w.toasts).toContain('agent-dev work failed: work: something broke')
  await $.command.run({ command: 'agent-dev', args: 'stop' })
})

test('an unknown argument, or extra words after a verb, answers with the usage', async ($, on) => {
  const w = world(on)
  const usage = 'usage: /agent-dev [start|stop|decisions|pause [reason]|resume|seats [work N] [review N]|seats reset|init [flags]|check-board [--item ID]]'
  expect((await $.command.run({ command: 'agent-dev', args: 'go' })).text).toBe(usage)
  expect((await $.command.run({ command: 'agent-dev', args: 'resume extra' })).text).toBe(usage)
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions extra' })).text).toBe(usage)
  expect(w.calls.some(c => c.argv[2] === 'resume' || c.argv[2] === 'decisions')).toBe(false)
})

type Asked = { question: string; header: string; options: string[] }
type AskInput = { questions: { question: string; header: string; options: { label: string }[] }[] }

/** Answers each AskUserQuestion dialog with the next reply, in order; `null`, or none left,
 *  closes it. Returns what each dialog asked. */
function dialogs(on: On, replies: (string | null)[]): Asked[] {
  const asked: Asked[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const { questions } = e as unknown as AskInput
    const q = questions[0]
    if (!q) return { deny: 'no question' }
    asked.push({ question: q.question, header: q.header, options: q.options.map(o => o.label) })
    const reply = replies.shift() ?? null
    if (reply === null) return { deny: 'dismissed' }
    return { result: { questions, answers: { [q.question]: reply } } }
  })
  return asked
}

const answers = (w: ReturnType<typeof world>) => w.calls.filter(c => c.argv[2] === 'answer').map(c => c.argv.slice(3))

test('/agent-dev decisions asks every repo\'s decisions in order, one dialog each, and posts each typed answer', async ($, on) => {
  const second = { ...DECISION, repo: 'api', id: '7', title: 'Which region', question: 'eu or us?' }
  const w = world(on, { decisions: JSON.stringify([DECISION, second]) })
  const asked = dialogs(on, ['blue', 'eu'])
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions' })).text)
    .toBe('answer ok\nanswer ok\nagent-dev: 2 answered, 0 still pending')
  // Every repo: no --path, so a session in no repo's checkout can answer too.
  expect(w.calls.find(c => c.argv[2] === 'decisions')?.argv).toEqual(['bun', 'src/cli.ts', 'decisions'])
  expect(asked).toEqual([
    { question: 'Pick a colour (web #42)\nhttps://example.invalid/42\nred or blue?', header: '#42',
      options: ['Skip this one', 'Stop asking'] },
    { question: 'Which region (api #7)\nhttps://example.invalid/42\neu or us?', header: '#7',
      options: ['Skip this one', 'Stop asking'] },
  ])
  expect(answers(w)).toEqual([['web', '42', 'blue'], ['api', '7', 'eu']])
})

test('/agent-dev decisions: Skip leaves one pending; Stop ends the round before the rest', async ($, on) => {
  const list = ['1', '2', '3'].map(id => ({ ...DECISION, id }))
  const w = world(on, { decisions: JSON.stringify(list) })
  const asked = dialogs(on, ['Skip this one', 'Stop asking'])
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions' })).text)
    .toBe('skipped web #1\nagent-dev: 0 answered, 3 still pending')
  expect(asked.map(a => a.header)).toEqual(['#1', '#2'])
  expect(answers(w)).toEqual([])
})

test('/agent-dev decisions: closing a dialog ends the round and keeps what was answered', async ($, on) => {
  const list = ['1', '2', '3'].map(id => ({ ...DECISION, id }))
  const w = world(on, { decisions: JSON.stringify(list) })
  const asked = dialogs(on, ['green', null])
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions' })).text)
    .toBe('answer ok\nagent-dev: 1 answered, 2 still pending')
  expect(asked).toHaveLength(2)
  expect(answers(w)).toEqual([['web', '1', 'green']])
})

test('/agent-dev decisions: nothing pending opens no dialog', async ($, on) => {
  world(on)
  const asked = dialogs(on, [])
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions' })).text).toBe('agent-dev: no decisions pending')
  expect(asked).toHaveLength(0)
})

test('/agent-dev decisions: a failed list answers with its first stderr line and opens no dialog', async ($, on) => {
  world(on, { exit: { decisions: 2 }, err: { decisions: 'decisions failed: no state-dir.txt\nmore' } })
  const asked = dialogs(on, [])
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions' })).text)
    .toBe('agent-dev decisions failed: decisions failed: no state-dir.txt')
  expect(asked).toHaveLength(0)
})

test('/agent-dev decisions: a board item with no question points at the item; a long id fits the header', async ($, on) => {
  const tagged = { ...DECISION, id: '4288519123456', question: '', source: 'board' }
  world(on, { decisions: JSON.stringify([tagged]) })
  const asked = dialogs(on, [null])
  await $.command.run({ command: 'agent-dev', args: 'decisions' })
  expect(asked).toEqual([{
    question: 'Pick a colour (web #4288519123456)\nhttps://example.invalid/42\nThe question is on the item.',
    header: '#42885191234', options: ['Skip this one', 'Stop asking'],
  }])
})

test('/agent-dev decisions refreshes the pane after an answer only while the pane is open', async ($, on) => {
  const w = world(on, { decisions: JSON.stringify([DECISION]) })
  dialogs(on, ['blue', 'blue'])
  const scoped = () => w.calls.filter(c => c.argv[2] === 'decisions' && c.argv[3] === '--path').length
  w.state.listed = false
  await $.command.run({ command: 'agent-dev', args: 'decisions' })
  expect(scoped()).toBe(0)                 // a session in no repo's checkout gets no failing refresh
  w.state.listed = true
  await $.command.run({ command: 'agent-dev', args: 'decisions' })
  expect(scoped()).toBe(1)
})

test('/agent-dev decisions: a failed answer shows why and stays pending', async ($, on) => {
  world(on, { decisions: JSON.stringify([DECISION]), exit: { answer: 2 } })
  dialogs(on, ['blue'])
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions' })).text)
    .toBe('agent-dev answer failed: answer: something broke\nagent-dev: 0 answered, 1 still pending')
})

test('/agent-dev pause passes the reason as one argument, then refreshes status', async ($, on) => {
  const w = world(on, { out: { pause: 'paused web: deploy freeze\nsecond line\n' } })
  expect((await $.command.run({ command: 'agent-dev', args: 'pause deploy freeze' })).text).toBe('paused web: deploy freeze')
  expect(w.calls.find(c => c.argv[2] === 'pause')?.argv)
    .toEqual(['bun', 'src/cli.ts', 'pause', '--path', ROOT, 'deploy freeze'])
  const verbs = w.calls.map(c => c.argv[2])
  expect(verbs.lastIndexOf('status')).toBeGreaterThan(verbs.indexOf('pause'))
})

test('/agent-dev pause with no reason passes none', async ($, on) => {
  const w = world(on)
  await $.command.run({ command: 'agent-dev', args: 'pause' })
  expect(w.calls.find(c => c.argv[2] === 'pause')?.argv).toEqual(['bun', 'src/cli.ts', 'pause', '--path', ROOT])
})

test('/agent-dev resume exit 1 answers with its stdout line', async ($, on) => {
  const w = world(on, { exit: { resume: 1 }, out: { resume: 'web not paused\n' } })
  expect((await $.command.run({ command: 'agent-dev', args: 'resume' })).text).toBe('web not paused')
  expect(w.calls.find(c => c.argv[2] === 'resume')?.argv).toEqual(['bun', 'src/cli.ts', 'resume', '--path', ROOT])
  expect(w.toasts.some(t => t.includes('failed'))).toBe(false)
})

test('/agent-dev pause exit 2 answers with its first stderr line', async ($, on) => {
  world(on, { exit: { pause: 2 } })
  expect((await $.command.run({ command: 'agent-dev', args: 'pause' })).text).toBe('agent-dev pause failed: pause: something broke')
})

test('/agent-dev seats passes each word as its own argument, then refreshes status', async ($, on) => {
  const line = 'web: work 3 (seats), review 0 (seats); total 8 (user.toml); filling the new seats now'
  const w = world(on, { out: { seats: `${line}\n` } })
  expect((await $.command.run({ command: 'agent-dev', args: 'seats work 3 review 0' })).text).toBe(line)
  expect(w.calls.find(c => c.argv[2] === 'seats')?.argv)
    .toEqual(['bun', 'src/cli.ts', 'seats', '--path', ROOT, 'work', '3', 'review', '0'])
  const verbs = w.calls.map(c => c.argv[2])
  expect(verbs.lastIndexOf('status')).toBeGreaterThan(verbs.indexOf('seats'))
})

test('/agent-dev check-board checks this repo and shows every line, a refusal included', async ($, on) => {
  const out = 'web: Bug WEB-7: claim ok, close ok\nweb: Product Backlog Item WEB-9: claim ok, close REFUSED (Custom.Effort is required)\n'
  const w = world(on, { exit: { 'check-board': 1 }, out: { 'check-board': out } })
  expect((await $.command.run({ command: 'agent-dev', args: 'check-board --item 9' })).text).toBe(out.trim())
  expect(w.calls.find(c => c.argv[2] === 'check-board')?.argv)
    .toEqual(['bun', 'src/cli.ts', 'check-board', '--path', ROOT, '--item', '9'])
})

test('/agent-dev check-board that cannot read the board says why', async ($, on) => {
  world(on, { exit: { 'check-board': 2 }, err: { 'check-board': 'check-board could not read the board: az exited 1\nmore' } })
  expect((await $.command.run({ command: 'agent-dev', args: 'check-board' })).text)
    .toBe('agent-dev check-board failed: check-board could not read the board: az exited 1')
})

test('/agent-dev seats with no words shows every line it prints', async ($, on) => {
  const w = world(on, { out: { seats: 'web: work 2 (user.toml)\napi: work 1 (seats)\n' } })
  expect((await $.command.run({ command: 'agent-dev', args: 'seats' })).text).toBe('web: work 2 (user.toml)\napi: work 1 (seats)')
  expect(w.calls.find(c => c.argv[2] === 'seats')?.argv).toEqual(['bun', 'src/cli.ts', 'seats', '--path', ROOT])
})

test('/agent-dev seats exit 2 answers with its first stderr line', async ($, on) => {
  world(on, { exit: { seats: 2 } })
  expect((await $.command.run({ command: 'agent-dev', args: 'seats total 10' })).text).toBe('agent-dev seats failed: seats: something broke')
})

test('/agent-dev init passes the session root, then each word, a quoted one whole', async ($, on) => {
  const out = 'added    repo \'widgets\' to C:\\cfg\\user.toml\nwrote    C:\\repos\\widgets\\.agent-dev.toml\nnext     run `/agent-dev start`\n'
  const w = world(on, { out: { init: out } })
  expect((await $.command.run({ command: 'agent-dev', args: 'init --ado-project "Global Self Service" --ado-tag fusion' })).text)
    .toBe(out.trim())
  expect(w.calls.find(c => c.argv[2] === 'init')?.argv).toEqual(
    ['bun', 'src/cli.ts', 'init', '--path', ROOT, '--ado-project', 'Global Self Service', '--ado-tag', 'fusion'])
  const verbs = w.calls.map(c => c.argv[2])
  expect(verbs.lastIndexOf('status')).toBeGreaterThan(verbs.indexOf('init'))
})

test('/agent-dev init with no words passes the session root alone', async ($, on) => {
  const w = world(on)
  await $.command.run({ command: 'agent-dev', args: 'init' })
  expect(w.calls.find(c => c.argv[2] === 'init')?.argv).toEqual(['bun', 'src/cli.ts', 'init', '--path', ROOT])
})

test('/agent-dev init exit 1 answers with its stdout; exit 2 with its first stderr line', async ($, on) => {
  const opts: World = { exit: { init: 1 }, out: { init: 'ok       user.toml\nskipped  .agent-dev.toml: pull it\n' } }
  world(on, opts)
  expect((await $.command.run({ command: 'agent-dev', args: 'init' })).text).toBe('ok       user.toml\nskipped  .agent-dev.toml: pull it')
  opts.exit = { init: 2 }
  expect((await $.command.run({ command: 'agent-dev', args: 'init' })).text).toBe('agent-dev init failed: init: something broke')
})

test('the status line says paused while status reports a PAUSED line', async ($, on) => {
  const out = { status: 'PAUSED web since 2026-10-07 10:30: deploy freeze\nweb: 0 running' }
  const w = world(on, { out })
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()
  expect(w.statuses.at(-1)).toMatch(/^agent-dev: loop on \| paused \| work exit 0 at \d\d:\d\d$/)
  out.status = 'web: 0 running'
  await $.command.run({ command: 'agent-dev', args: 'resume' })
  expect(w.statuses.at(-1)).toMatch(/^agent-dev: loop on \| work exit 0 at \d\d:\d\d$/)
  await $.command.run({ command: 'agent-dev', args: 'stop' })
})

test('answering a decision runs answer with its repo and id, on every surface with input', async ($, on) => {
  const w = world(on, { decisions: JSON.stringify([DECISION]) })
  expect((await $.command.run({ command: 'agent-dev' })).text).toBe('agent-dev: 1 decision pending')
  expect(w.toasts).toContain('agent-dev: 1 decision waiting on you')
  expect(w.works()).toBe(0)                // opening the pane is read-only
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'agent-dev', surface, component: 'Pane', requestId: 'agent-dev', props: PANE })
    expect(await ui.find({ type: 'Text', text: /red or blue/ })).toBeDefined()
    await ui.input({ key: 'answer:web:42', text: 'blue' })
    await ui.unmount()
  }
  expect(w.calls.filter(c => c.argv[2] === 'answer').map(c => c.argv)).toEqual([
    ['bun', 'src/cli.ts', 'answer', 'web', '42', 'blue'],
    ['bun', 'src/cli.ts', 'answer', 'web', '42', 'blue'],
  ])
})

const mountPane = ($: Parameters<Parameters<typeof test>[1]>[0], surface: 'terminal' | 'desktop' = 'terminal') =>
  $.ui.mount({ plugin: 'agent-dev', surface, component: 'Pane', requestId: 'agent-dev', props: PANE })

test('the pane draws a block per slot; a stuck one is red and takes the focus ring', async ($, on) => {
  world(on, { board: board([
    slot(),
    slot({ key: 'slot:1:7', index: 1, kind: 'review', jobId: '7', agentStatus: 'idle', pr: 7 }),
    slot({ key: 'slot:2:9', index: 2, jobId: '9', phase: 'passive', agentStatus: 'idle', since: '11:30', stuck: 'stalled' }),
  ]) })
  await $.command.run({ command: 'agent-dev' })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await mountPane($, surface)
    const blocks = await ui.findAll({ type: 'Button' })
    expect(blocks.map(b => [b.key, b.props.label, b.props.autoFocus])).toEqual([
      ['slot:0:540', '[0] web #540', undefined],
      ['slot:1:7', '[1] web review #7', undefined],
      ['slot:2:9', '[2] web #9', true],
    ])
    expect((await ui.find({ key: 'slot:2:9:box' }))?.props.borderColor).toBe('red')
    expect((await ui.find({ type: 'Text', text: /^STALLED: idle since 11:30$/ }))?.props.color).toBe('red')
    expect(await ui.find({ type: 'Text', text: /^idle since 12:04  PR #7$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^web: active 1\/2/ })).toBeDefined()
    await ui.unmount()
  }
})

test('a working block pulses on the tick; an idle one holds still', async ($, on) => {
  const w = world(on, { board: board([slot(), slot({ key: 'slot:1:7', index: 1, jobId: '7', agentStatus: 'idle' })]) })
  await $.command.run({ command: 'agent-dev' })
  const ui = await mountPane($)
  const dims = () => Promise.all(['slot:0:540:box', 'slot:1:7:box'].map(async key => (await ui.find({ key }))?.props.borderDimColor))
  const [working, idle] = await dims()
  await w.clock.advance(500)
  expect(await dims()).toEqual([!working, true])
  expect(idle).toBe(true)
  expect((await ui.find({ key: 'slot:0:540:box' }))?.props.borderColor).toBe('claude')
  expect(w.invalidations()).toBeGreaterThan(0)
})

test('a change to the slot table reloads the board; an idle board makes no repaint and no run', async ($, on) => {
  const w = world(on, { board: board([slot({ agentStatus: 'idle' })]) })
  await $.command.run({ command: 'agent-dev' })
  const ui = await mountPane($)
  await w.clock.advance(1000)              // the first stat records the mtime: one reload
  const runs = w.boards()
  await w.clock.advance(5000)
  expect(w.boards()).toBe(runs)
  expect(w.invalidations()).toBe(0)
  w.state.board = board([slot({ agentStatus: 'idle' }), slot({ key: 'slot:1:7', index: 1, jobId: '7' })])
  w.state.mtime = 2
  await w.clock.advance(1000)
  expect(w.boards()).toBe(runs + 1)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.key)).toEqual(['slot:0:540', 'slot:1:7'])
})

test('a hidden tab polls nothing but keeps ticking; a closed pane stops the ticker', async ($, on) => {
  const w = world(on)
  await $.command.run({ command: 'agent-dev' })
  const ui = await mountPane($)
  await w.clock.advance(1000)
  const stats = w.tableStats()
  expect(stats).toBeGreaterThan(0)
  w.state.shown = false                    // a tab behind another: no render may bring it back
  let looks = w.panes()
  await w.clock.advance(5000)
  expect(w.tableStats()).toBe(stats)
  expect(w.panes()).toBeGreaterThan(looks)
  w.state.shown = true                     // back in front, with no render
  await w.clock.advance(1000)
  expect(w.tableStats()).toBeGreaterThan(stats)
  w.state.listed = false                   // closed
  await w.clock.advance(500)
  looks = w.panes()
  await w.clock.advance(5000)
  expect(w.panes()).toBe(looks)
  w.state.listed = true                    // /agent-dev opens it again, and its render starts a ticker
  await ui.redraw()
  await w.clock.advance(500)
  expect(w.panes()).toBeGreaterThan(looks)
})

test('Enter on a block focuses its agent pane; a failure or a missing pane toasts', async ($, on) => {
  const opts: World = { board: board([slot(), slot({ key: 'slot:1:7', index: 1, jobId: '7', agent: '' })]) }
  const w = world(on, opts)
  await $.command.run({ command: 'agent-dev' })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await mountPane($, surface)
    await ui.press({ key: 'slot:0:540' })
    await ui.unmount()
  }
  expect(w.herdrs()).toEqual([['herdr', 'agent', 'focus', 'web-540'], ['herdr', 'agent', 'focus', 'web-540']])
  const ui = await mountPane($)
  await ui.press({ key: 'slot:1:7' })
  expect(w.toasts).toContain('agent-dev: web 7 has no pane yet')
  expect(w.herdrs()).toHaveLength(2)
  opts.exit = { focus: 1 }
  await ui.press({ key: 'slot:0:540' })
  expect(w.toasts).toContain('agent-dev: focus web-540 failed: no agent named web-540')
})

test('a failed board run keeps the last blocks and says why', async ($, on) => {
  const opts: World = { board: board([slot()]) }
  world(on, opts)
  await $.command.run({ command: 'agent-dev' })
  opts.exit = { board: 2 }
  await $.command.run({ command: 'agent-dev' })
  const ui = await mountPane($)
  expect(await ui.find({ type: 'Text', text: /^board failed: board: something broke\. \/agent-dev tries again\.$/ })).toBeDefined()
  expect((await ui.findAll({ type: 'Button' })).map(b => b.key)).toEqual(['slot:0:540'])
})

/** `herdr pane layout` for a 310x90 tab split in two, the session's pane `w1:p2` being `mine`. */
const layout = (mine: { width: number; height: number }) => JSON.stringify({ result: { layout: {
  area: { x: 0, y: 0, width: 310, height: 90 },
  panes: [{ pane_id: 'w1:p1', rect: { x: 0, y: 0, width: 310, height: 90 } },
          { pane_id: 'w1:p2', rect: { x: 0, y: 0, ...mine } }],
} } })

test('/agent-dev fills a session pane that is half its herdr tab or less', async ($, on) => {
  const opts: World = { env: { HERDR_PANE_ID: 'w1:p2' }, layout: layout({ width: 155, height: 90 }) }
  const w = world(on, opts)
  await $.command.run({ command: 'agent-dev' })
  expect(w.herdrs()).toEqual([['herdr', 'pane', 'layout', '--pane', 'w1:p2']])
  expect(w.opens.at(-1)).toMatchObject({ id: 'agent-dev', focus: true, rows: 90, columns: 155 })
  opts.layout = layout({ width: 310, height: 45 })      // a top-and-bottom split: half the size too
  await $.command.run({ command: 'agent-dev' })
  expect(w.opens.at(-1)).toMatchObject({ rows: 45, columns: 310 })
  opts.layout = layout({ width: 156, height: 90 })      // more than half: the engine's own size
  await $.command.run({ command: 'agent-dev' })
  expect(w.opens.at(-1)).not.toHaveProperty('rows')
  expect(w.opens.at(-1)).not.toHaveProperty('columns')
})

test('outside herdr, /agent-dev opens the pane at the engine\'s size and asks herdr nothing', async ($, on) => {
  const w = world(on)
  await $.command.run({ command: 'agent-dev' })
  expect(w.herdrs()).toEqual([])
  expect(w.opens.at(-1)).toEqual({ id: 'agent-dev', title: 'agent-dev', focus: true })
})

test('when herdr cannot give the layout, /agent-dev opens the pane at the engine\'s size', async ($, on) => {
  const w = world(on, { env: { HERDR_PANE_ID: 'w1:p2' } })
  await $.command.run({ command: 'agent-dev' })
  expect(w.herdrs()).toHaveLength(1)
  expect(w.opens.at(-1)).toEqual({ id: 'agent-dev', title: 'agent-dev', focus: true })
})

test('the blocks come right under the loop line, before the last work and the report', async ($, on) => {
  const w = world(on, { board: board([slot()]) })
  await $.command.run({ command: 'agent-dev', args: 'start' })
  await w.clock.settle()
  await $.command.run({ command: 'agent-dev' })
  const ui = await mountPane($)
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  const at = (re: RegExp) => texts.findIndex(t => re.test(t))
  expect(at(/^Loop on/)).toBe(0)
  expect(at(/^web: active/)).toBe(1)
  expect(at(/^Last work at/)).toBeGreaterThan(at(/^Fix the login redirect$/))
  expect(at(/^Report$/)).toBeGreaterThan(at(/^Last work at/))
  await $.command.run({ command: 'agent-dev', args: 'stop' })
})

test('a block names what the merge gate waits on, and how long Copilot has taken', async ($, on) => {
  world(on, { board: board([
    slot({ phase: 'passive', agentStatus: 'idle', pr: 12, outcome: 'pr-opened', gate: 'waiting-copilot', gateMinutes: 35 }),
    slot({ key: 'slot:1:8', index: 1, jobId: '8', phase: 'passive', agentStatus: 'idle', pr: 13, outcome: 'pr-opened', gate: 'waiting-human', gateMinutes: 0 }),
  ]) })
  await $.command.run({ command: 'agent-dev' })
  const ui = await mountPane($, 'terminal')
  expect(await ui.find({ type: 'Text', text: /^gate: waiting on Copilot \(35m\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^gate: waiting on a person$/ })).toBeDefined()
  await ui.unmount()
})

test('/agent-dev decisions asks about a PR Copilot has not reviewed, with its question', async ($, on) => {
  const copilot = { ...DECISION, id: '12', source: 'copilot', question: 'Copilot has not reviewed PR #12\'s latest commit after 40 minutes.' }
  const w = world(on, { decisions: JSON.stringify([copilot]) })
  const asked = dialogs(on, ['retry'])
  expect((await $.command.run({ command: 'agent-dev', args: 'decisions' })).text).toContain('1 answered')
  expect(asked[0]?.question).toContain('Copilot has not reviewed PR #12')
  expect(answers(w)).toEqual([['web', '12', 'retry']])
})
