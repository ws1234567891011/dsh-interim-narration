// Test-only Host plugin, copied into an isolated headless profile. Read the
// registered wire projection, never the narration plugin's private state.
import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

export const name = 'narration-progress-probe'
export const inject = ['sessionProjections']
const key = 'interimNarrationProgress'
const observed = new Set(['turn/start', 'assistant/message', 'tool/result', 'turn/end'])
const tools = [
  { name: 'subagent', id: 'call_probe_1', category: 'delegate' },
  { name: 'list_agents', id: 'call_probe_2', category: 'inspect' },
]

// Only constant phase labels and trusted field names may reach the report.
// In particular, never serialize a rejected view, an event or a thrown error.
function checkBatch(view, { calls, pending, firstTime, ...batch }) {
  if (view === null || typeof view !== 'object' || Array.isArray(view)) return 'missing batch'
  if (typeof view.narrated !== 'boolean') return 'invalid narrated'
  const total = calls.length
  const done = total - pending.size
  const prior = view.previous
  if (batch.turnTotal === total) {
    if (prior !== null) return 'stale previous batch'
  } else if (!prior || Reflect.ownKeys(prior).length !== 4 || !Array.isArray(prior.categories) ||
      prior.categories.length !== 1 || prior.categories[0] !== tools[0].category || prior.total !== 1 ||
      prior.failed !== 0 || prior.cancelled !== 0) return 'invalid previous batch'
  // Each scripted call has a distinct category. Preserve assistant call order
  // even when the second result arrives first, including settled zero slots.
  const expected = {
    ...batch, total, done, previous: prior, failed: 0, cancelled: 0,
    categories: calls.map(tool => tool.category),
    pendingCounts: calls.map(tool => pending.has(tool.id) ? 1 : 0),
    narrated: view.narrated, graceStartedAt: view.narrated ? null : firstTime,
  }
  if (Reflect.ownKeys(view).length !== Object.keys(expected).length) return 'unexpected wire fields'
  for (const [field, value] of Object.entries(expected)) {
    if (!Object.hasOwn(view, field) || !isDeepStrictEqual(view[field], value)) return `invalid ${field}`
  }
  const phase = !done ? 'batch' : pending.size ? 'partial' : 'result'
  return `${phase}:${view.narrated ? 'narrated' : 'quiet'}`
}

export function apply(ctx, { reportFile }) {
  let turn, batch
  function inspect(session, { type, data, time }) {
    const { values, meta } = ctx.sessionProjections.getProjections(session, [key])
    if (meta[key]?.registered !== true || meta[key].error !== false || !Object.hasOwn(values, key)) {
      return 'projection missing or stopped'
    }
    const view = values[key]
    if (type === 'turn/start') {
      turn = data.turn
      batch = undefined
      return view === null ? 'start' : 'stale at start'
    }
    if (data.turn !== turn) return 'unexpected turn'
    if (type === 'turn/end') return view === null ? 'end' : 'stale at end'
    if (type === 'assistant/message') {
      const calls = data.message.content.filter(block => block.type === 'tool-call')
      if (!calls.length) return view === null ? 'final' : 'stale after final answer'
      const offset = batch?.turnTotal ?? 0
      const turnTotal = offset + calls.length
      const expected = tools.slice(offset, turnTotal)
      if (calls.length !== expected.length || expected.some((tool, i) => calls[i].name !== tool.name || calls[i].id !== tool.id)) {
        return 'unexpected tool batch'
      }
      // Step order is authoritative. Two commits may share a millisecond, or
      // the wall clock may have gone backwards during the first tool call.
      if (batch && data.step <= batch.step) return 'indistinct tool batches'
      batch = {
        calls: expected, pending: new Set(expected.map(tool => tool.id)), turn, step: data.step, turnTotal,
        startedAt: time, firstTime: Math.min(batch?.firstTime ?? time, time),
      }
      // Prove the adapter committed reasoning on this tool message without
      // reading its payload. A silently dropped delta must not pass as quiet.
      const phase = checkBatch(view, batch)
      const content = data.message.content
      const firstText = content.findIndex(block => block.type === 'text' && block.text.trim())
      const firstCall = content.findIndex(block => block.type === 'tool-call')
      const order = firstText < 0 ? 'none' : firstText < firstCall ? 'before' : 'after'
      return `${phase}:${order}${content.some(block => block.type === 'reasoning') ? ':reasoning' : ''}`
    }
    if (!batch || data.step !== batch.step || data.message.isError || data.error ||
        !batch.pending.delete(data.message.toolCallId)) return 'unexpected tool result'
    return checkBatch(view, batch)
  }

  ctx.on('session/event', (session, event) => {
    const { parentSession, origin, delegationDepth } = session.header
    if (parentSession != null || origin != null || delegationDepth > 0 || !observed.has(event.type)) return
    // DSH contains listener failures; report them explicitly to the test process.
    let status
    try { status = inspect(session, event) } catch { status = 'projection read failed' }
    fs.appendFileSync(reportFile, `${status}\n`)
  })
}
