// A read-only DSH Session projection. Keep prompt policy out of the fold:
// settings can change while a turn is running, or between checkpoint and replay.
export const PROGRESS_KEY = 'interimNarrationProgress'

const groups = {
  read: ['read', 'read_image'],
  document: ['office_convert', 'document_convert', 'office_render', 'document_render', 'office_recalculate', 'document_recalculate'],
  find: ['glob', 'grep', 'session_search', 'session_event_search', 'memory_search', 'cache_search'],
  web: ['web_search', 'web_fetch', 'advanced_search', 'multi_search', 'platform_search', 'research', 'domain_search'],
  edit: ['write', 'edit', 'apply_patch'],
  command: ['bash', 'pwsh', 'run_code', 'terminal_send'],
  delegate: ['subagent', 'subagent_fork', 'workflow'],
  inspect: ['skill', 'cordis_inspect', 'session_event_read', 'session_event_trace', 'session_trace', 'list_agents', 'job_list'],
  tasks: ['todo_write', 'get_goal', 'update_goal', 'create_goal', 'team_task_list', 'team_task_update'],
  wait: ['wait_agent', 'job_output'],
}
const categories = new Map(Object.entries(groups).flatMap(([group, names]) => names.map(name => [name, group])))
const validKinds = new Set([...Object.keys(groups), 'other'])

// Strip at most one acknowledgement. Reject only an exact transition or
// nothing after it: “OK, now the next part: stock” still contains useful news.
const ACK_PREFIX = /^(?:好的?|收到|明白了?|可以|ok(?:ay)?|sure|gotit|understood)/u
const TRANSITIONS = new Set(['我继续', '现在处理下一部分', 'continuing', 'nowthenextpart'])

function isProgress(text) {
  if (!/[\p{L}\p{N}]/u.test(text)) return false
  if (text.length > 128) return true
  const rest = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '').replace(ACK_PREFIX, '')
  return rest.length > 0 && !TRANSITIONS.has(rest)
}

// A late note doesn't count as an opening, but it *does* make a second
// progress indicator redundant. Ignore reasoning, tool inputs and outputs.
export function inspectStep(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  let hasText = false
  let toolCalls = 0
  let before = '', after = ''
  for (const block of content) {
    if (block?.type === 'tool-call') toolCalls++
    else if (block?.type === 'text' && typeof block.text === 'string') {
      if (block.text.trim()) hasText = true
      if (!toolCalls) before += block.text
      else after += block.text
    }
  }
  const hasNote = isProgress(before.trim())
  return { hasText, toolCalls, hasNote, narrated: hasNote || isProgress(after.trim()) }
}

const natural = n => Number.isSafeInteger(n) && n >= 0
const validId = id => typeof id === 'string' && id.length > 0

// The registry uses synchronous parse() for both checkpoint and wire values.
// Validate the exact JSON shape, including restored data; never pass through
// free-form strings, call ids, or additional properties to a client.
function shape(fields, valid) {
  const keys = fields.split(' ')
  return { parse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k)) || !valid(value)) {
      throw new TypeError('Invalid interim narration progress')
    }
    return value
  } }
}

const batch = shape('turn step categories total done failed cancelled narrated turnTotal startedAt graceStartedAt', b =>
  [b.turn, b.step, b.total, b.done, b.failed, b.cancelled, b.turnTotal, b.startedAt].every(natural) &&
  b.total > 0 && b.total <= b.turnTotal && b.failed + b.cancelled <= b.done && b.done <= b.total &&
  (b.graceStartedAt === null || (!b.narrated && !b.failed && natural(b.graceStartedAt) && b.graceStartedAt <= b.startedAt)) &&
  typeof b.narrated === 'boolean' && Array.isArray(b.categories) &&
  b.categories.length > 0 && b.categories.length <= Math.min(b.total, validKinds.size) &&
  new Set(b.categories).size === b.categories.length && b.categories.every(k => validKinds.has(k)))
const viewSchema = { parse: v => v === null ? null : batch.parse(v) }
const stateSchema = shape('cut turn step turnTotal pending view', s => {
  if (!natural(s.cut) || !(s.turn === null || natural(s.turn)) || !natural(s.step) || !natural(s.turnTotal) ||
      !Array.isArray(s.pending) || !s.pending.every(validId) ||
      new Set(s.pending).size !== s.pending.length) return false
  const view = viewSchema.parse(s.view)
  return view === null ? !s.pending.length : view.turn === s.turn && view.step === s.step &&
    view.turnTotal === s.turnTotal && view.total - view.done === s.pending.length
})

function empty(cut, turn = null) {
  return { cut, turn, step: 0, turnTotal: 0, pending: [], view: null }
}

function hide(state) {
  return state.view === null ? state : { ...state, pending: [], view: null }
}

// Preserve just the reveal clock across a run of completed, quiet batches.
// null means no grace period (hidden by prose, or revealed early by an error).
// Use event time alone so replay and live delivery produce identical views.
function graceStart(previous, narrated, time) {
  if (narrated) return null
  if (!previous || previous.narrated || previous.done !== previous.total) return time
  return previous.graceStartedAt === null ? null : Math.min(previous.graceStartedAt, time)
}

function update(state, event) {
  const { type, data, seq, time } = event
  if (seq < state.cut || !natural(data?.turn)) return state
  const { turn, step, message } = data
  if (type === 'turn/start') return state.turn !== null && turn <= state.turn ? state : empty(state.cut, turn)
  if (state.turn === null || state.turn !== turn) return state
  if (type === 'turn/end') return empty(state.cut)
  if (!natural(step)) return state
  if (type === 'assistant/message') {
    if (step <= state.step) return state
    if (data.interrupted) return hide(state)
    const { narrated, toolCalls } = inspectStep(message)
    const next = { ...hide(state), step }
    if (!toolCalls || !natural(time)) return next
    const ids = new Set()
    const kinds = new Set()
    for (const block of message.content) {
      if (block?.type !== 'tool-call') continue
      if (!validId(block.id) || ids.has(block.id)) return next
      ids.add(block.id)
      kinds.add(categories.get(block.name) ?? 'other')
    }
    // Give known categories priority over generic, unknown tools.
    if (kinds.delete('other')) kinds.add('other')
    const turnTotal = state.turnTotal + ids.size
    const view = {
      turn, step, categories: [...kinds], total: ids.size, done: 0, failed: 0, cancelled: 0, narrated, turnTotal,
      startedAt: time, graceStartedAt: graceStart(state.view, narrated, time),
    }
    return { ...next, turnTotal, pending: [...ids], view }
  }
  if (!state.view) return state
  if (type === 'assistant/attempt' && step > state.step) return hide(state)
  if (step !== state.step) return state
  if (type === 'step/end' && state.pending.length) return hide(state)
  if (type !== 'tool/result') return state
  const id = message?.toolCallId ?? message?.source?.callId
  if (!state.pending.includes(id)) return state
  const pending = state.pending.filter(other => other !== id)
  // DSH logs a cancellation as an error result, even for calls that never
  // started. It settles just that call, not necessarily the entire turn.
  const aborted = data.error?.name === 'AbortError' &&
    (data.error.code === 'ABORTED' || data.error.code === 'ABORTED_BEFORE_DISPATCH')
  const cancelled = state.view.cancelled + (aborted ? 1 : 0)
  const failed = state.view.failed + (!aborted && (data.error || message?.isError) ? 1 : 0)
  const graceStartedAt = failed ? null : state.view.graceStartedAt
  return { ...state, pending, view: { ...state.view, done: state.view.done + 1, failed, cancelled, graceStartedAt } }
}

export const progressProjection = {
  key: PROGRESS_KEY, stateVersion: 4, stateSchema,
  init: (_header, inheritedEventCount = 0) => empty(inheritedEventCount),
  apply: update,
  wire: { viewSchema, view: state => state.view, summary: false },
}
