// Test-only Host plugin, copied into an isolated headless profile. Read the
// registered wire projection, never the narration plugin's private state.
import fs from 'node:fs'

export const name = 'narration-progress-probe'
export const inject = ['sessionProjections']
const key = 'interimNarrationProgress'
const observed = new Set(['turn/start', 'assistant/message', 'tool/result', 'turn/end'])

// Only constant phase labels and trusted field names may reach the report.
// In particular, never serialize a rejected view, an event or a thrown error.
function checkBatch(view, batch, phase) {
  if (view === null || typeof view !== 'object' || Array.isArray(view)) return 'missing batch'
  if (typeof view.narrated !== 'boolean') return 'invalid narrated'
  if (!Array.isArray(view.categories) || view.categories.length !== 1 || view.categories[0] !== 'delegate') return 'invalid categories'
  const expected = {
    ...batch, categories: view.categories, total: 1, turnTotal: 1,
    done: phase === 'result' ? 1 : 0, failed: 0,
    narrated: view.narrated,
  }
  if (Reflect.ownKeys(view).length !== Object.keys(expected).length) return 'unexpected wire fields'
  for (const [field, value] of Object.entries(expected)) {
    if (!Object.hasOwn(view, field) || view[field] !== value) return `invalid ${field}`
  }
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
      if (calls.length !== 1 || calls[0].name !== 'subagent' || calls[0].id !== 'call_probe_1') {
        return 'unexpected tool batch'
      }
      batch = { turn, step: data.step, startedAt: time }
      return checkBatch(view, batch, 'batch')
    }
    if (!batch || data.step !== batch.step || data.message.toolCallId !== 'call_probe_1' ||
        data.message.isError || data.error) return 'unexpected tool result'
    return checkBatch(view, batch, 'result')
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
