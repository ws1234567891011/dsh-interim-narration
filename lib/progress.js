// A read-only DSH Session projection. Keep prompt policy out of the fold:
// settings can change while a turn is running, or between checkpoint and replay.
export const PROGRESS_KEY = 'interimNarrationProgress'

const groups = {
  read: ['read', 'read_image'],
  document: ['office_convert', 'document_convert', 'office_render', 'document_render', 'office_recalculate', 'document_recalculate'],
  find: ['glob', 'grep', 'session_search', 'session_event_search', 'memory_search', 'cache_search'],
  web: ['web_search', 'web_fetch', 'advanced_search', 'multi_search', 'platform_search', 'research', 'domain_search'],
  edit: ['write', 'edit', 'apply_patch'],
  command: ['bash', 'pwsh', 'run_code', 'cua_run_code', 'terminal_send'],
  delegate: ['subagent', 'subagent_fork', 'workflow'],
  inspect: ['skill', 'cordis_inspect', 'session_event_read', 'session_event_trace', 'session_trace', 'list_agents', 'job_list'],
  tasks: ['todo_write', 'get_goal', 'update_goal', 'create_goal', 'team_task_list', 'team_task_update'],
  wait: ['wait_agent', 'job_output'],
}
const categories = new Map(Object.entries(groups).flatMap(([group, names]) => names.map(name => [name, group])))
const validKinds = new Set([...Object.keys(groups), 'other'])

// Only suppress short notes made entirely of known fillers. Test each clause:
// “Working on it. Please wait.” is empty, “Working on item 2.” is not.
const ACK_PREFIX = /^(?:好的?|收到|明白了?|可以|(?:ok(?:ay)?|sure|got it|understood)\b) */u
const TRANSITIONS = new Set([
  '继续', '我继续', '继续处理', '我继续处理', '我会继续', '我会继续处理', '我来处理', '现在处理下一部分',
  '处理中', '正在处理', '正在处理中', '我正在处理', '我正在处理中', '我还在处理', '我还在处理中', '正在进行中',
  ...['稍候', '稍候片刻', '稍等', '稍等下', '稍等一下', '稍等片刻', '稍等一会', '稍等一会儿'].flatMap(s => [s, `请${s}`, `请您${s}`]),
  'next', 'continuing', 'i will continue', 'now the next part', 'on it', 'working on it', 'i am working on it',
  'still working on it', 'i am still working on it', 'im working on it', 'im still working on it', 'please wait',
  ...['one moment', 'just a moment', 'hold on', 'please hold on', 'please wait a moment'].flatMap(s => [s, `${s} please`]),
])

function isWait(token) {
  const rest = token.replace(ACK_PREFIX, '')
    .replace(/^(?:我?正在处理中?|处理中|我还在处理中?|正在进行中)(?=[请稍])/u, '')
  return rest === '' || TRANSITIONS.has(rest)
}

// A soft wrap can separate two waits OR split one phrase. Normalize once,
// then try the shortest ending first. complete[n] means the first n lines
// consist entirely of known waits. Never join paragraphs or tool calls.
function isWaitClause(part) {
  const words = part.replace(/[^\p{L}\p{N}\n]+/gu, ' ').trim().replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu, '$1')
  if (!words.includes('\n')) return isWait(words)
  const lines = words.split(/ *\n */u).filter(Boolean)
  const complete = [true]
  for (let end = 1; end <= lines.length; end++) {
    let span = ''
    for (let i = end - 1; i >= 0; i--) {
      const join = !span || (/\p{Script=Han}$/u.test(lines[i]) && /^\p{Script=Han}/u.test(span))
      span = lines[i] + (join ? '' : ' ') + span
      if (complete[i] && isWait(span)) {
        complete[end] = true
        break
      }
    }
  }
  return complete[lines.length] === true
}

function isProgress(text) {
  if (!/[\p{L}\p{N}]/u.test(text)) return false
  if (text.length > 128) return true
  const plain = text.normalize('NFKC').toLowerCase().replace(/\r\n?/gu, '\n').replace(/[^\S\n]+/gu, ' ')
  // A literal status such as `OK` is useful content, not an acknowledgement.
  // Keep identifiers intact; only ignore emphasis for short wait matching.
  if (/(?:`|^ *~~~)[\s\S]*[\p{L}\p{N}]|[a-z0-9][_*]+[a-z0-9]/mu.test(plain)) return true
  // Preserve list and quote boundaries before stripping emphasis: “* On”
  // starts a new item, but “*on*” may complete a wrapped “Hold on”.
  const normalized = plain.replace(/\n *(?:>|[*+-] )/gu, '\n\n').replace(/[*_]+/gu, '')
    .replace(/\bi['’]m\b/gu, 'i am').replace(/\bi['’]ll\b/gu, 'i will')
    // The comma can end a wait or join a trailing “please”.
    .replace(/\b(moment|on) *, *(?:\n *)?(?=please\b)/gu, '$1\n')
  return normalized.split(/[\p{P}]+|\n(?: *\n)+/u).some(part => !isWaitClause(part))
}

// A late note doesn't count as an opening, but it *does* make a second
// progress indicator redundant. Ignore reasoning, tool inputs and outputs.
export function inspectStep(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  let hasText = false
  let toolCalls = 0
  let segment = '', hasNote = false, narrated = false
  // Adjacent chunks form a sentence, but a tool always closes it. Never
  // splice fragments on opposite sides of a second call into a filler.
  function finishSegment() {
    narrated ||= isProgress(segment.trim())
    if (toolCalls === 0) hasNote = narrated
    segment = ''
  }
  for (const block of content) {
    if (block?.type === 'tool-call') {
      finishSegment()
      toolCalls++
    } else if (!narrated && block?.type === 'text' && typeof block.text === 'string') {
      if (block.text.trim()) hasText = true
      segment += block.text
    }
  }
  finishSegment()
  return { hasText, toolCalls, hasNote, narrated }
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

const validSummary = b =>
  [b.total, b.failed, b.cancelled].every(natural) && b.total > 0 && b.failed + b.cancelled <= b.total &&
  Array.isArray(b.categories) &&
  b.categories.length > 0 && b.categories.length <= Math.min(b.total, validKinds.size) &&
  new Set(b.categories).size === b.categories.length && Array.from(b.categories).every(k => validKinds.has(k))
const summary = shape('categories total failed cancelled', validSummary)

// Keep the category order fixed for the whole batch. A zero means that
// category has already returned at least one call, including errors/stops.
function validCounts({ categories, pendingCounts, total, done }) {
  if (!Array.isArray(pendingCounts) || pendingCounts.length !== categories.length) return false
  let remaining = total - done, settledKinds = 0
  for (const count of pendingCounts) {
    if (!natural(count) || count > remaining) return false
    remaining -= count
    if (count === 0) settledKinds++
  }
  return remaining === 0 && settledKinds <= done
}

const batch = shape('turn step categories pendingCounts total done failed cancelled narrated turnTotal startedAt graceStartedAt previous', b =>
  validSummary(b) && [b.turn, b.step, b.done, b.turnTotal, b.startedAt].every(natural) &&
  b.total <= b.turnTotal && b.failed + b.cancelled <= b.done && b.done <= b.total && validCounts(b) &&
  (b.graceStartedAt === null || (!b.narrated && !b.failed && natural(b.graceStartedAt) && b.graceStartedAt <= b.startedAt)) &&
  typeof b.narrated === 'boolean' && (b.previous === null ||
    (!b.narrated && summary.parse(b.previous).total <= b.turnTotal - b.total)))
const viewSchema = { parse: v => v === null ? null : batch.parse(v) }
// IDs stay in the host checkpoint, never in the published view.
const pendingCall = shape('id kind', entry => validId(entry.id) && validKinds.has(entry.kind))
const stateSchema = shape('cut turn step turnTotal pending view', s => {
  if (!natural(s.cut) || !(s.turn === null || natural(s.turn)) || !natural(s.step) || !natural(s.turnTotal) ||
      !Array.isArray(s.pending)) return false
  const view = viewSchema.parse(s.view)
  if (view === null) return !s.pending.length
  // The replay cursor can pass a settled batch while it waits for visible
  // output. A pending result must still belong to the exact current step.
  if (view.turn !== s.turn || view.step > s.step || (view.step < s.step && s.pending.length > 0) ||
      view.turnTotal !== s.turnTotal ||
      view.total - view.done !== s.pending.length) return false
  const ids = new Set()
  const counts = view.pendingCounts.slice()
  for (const entry of s.pending) {
    const { id, kind } = pendingCall.parse(entry)
    const index = view.categories.indexOf(kind)
    if (ids.has(id) || index < 0 || counts[index] === 0) return false
    ids.add(id)
    counts[index]--
  }
  return counts.every(count => count === 0)
})

function empty(cut, turn = null) {
  return { cut, turn, step: 0, turnTotal: 0, pending: [], view: null }
}

function hide(state) {
  return state.view === null ? state : { ...state, pending: [], view: null }
}

// Carry the reveal clock and ONE settled summary, never a chain of views.
// Use event time alone so replay and live delivery produce identical views.
function quietContinuity(prior, narrated, time) {
  if (narrated || !prior || prior.narrated || prior.done !== prior.total) {
    return { previous: null, graceStartedAt: narrated ? null : time }
  }
  const { categories, total, failed, cancelled, graceStartedAt } = prior
  return {
    previous: { categories, total, failed, cancelled },
    graceStartedAt: graceStartedAt === null ? null : Math.min(graceStartedAt, time),
  }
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
    const { hasText, narrated, toolCalls } = inspectStep(message)
    // A turn may continue after a reasoning-only message. Advance the cursor
    // without publishing a new batch or inspecting any reasoning payload.
    // Even a short final text ("OK"), file or image is a real handoff.
    if (!toolCalls && !hasText && state.view && state.pending.length === 0 &&
        Array.isArray(message?.content) && message.content.some(b => b?.type === 'reasoning') &&
        message.content.every(b => b?.type === 'reasoning' || b?.type === 'text')) {
      return { ...state, step }
    }
    const next = { ...hide(state), step }
    if (!toolCalls || !natural(time)) return next
    const ids = new Set()
    const pending = []
    const counts = new Map()
    for (const block of message.content) {
      if (block?.type !== 'tool-call') continue
      if (!validId(block.id) || ids.has(block.id)) return next
      ids.add(block.id)
      const kind = categories.get(block.name) ?? 'other'
      pending.push({ id: block.id, kind })
      counts.set(kind, (counts.get(kind) ?? 0) + 1)
    }
    // Give known categories priority over generic, unknown tools.
    const other = counts.get('other')
    if (counts.delete('other')) counts.set('other', other)
    const turnTotal = state.turnTotal + ids.size
    const view = {
      turn, step, categories: [...counts.keys()], pendingCounts: [...counts.values()],
      total: ids.size, done: 0, failed: 0, cancelled: 0, narrated, turnTotal,
      startedAt: time, ...quietContinuity(state.view, narrated, time),
    }
    return { ...next, turnTotal, pending, view }
  }
  if (!state.view) return state
  // An abandoned model attempt isn't a reply. A finished batch is still
  // waiting for one; only pending calls from an older step are now stale.
  if (type === 'assistant/attempt' && step > state.step && state.pending.length) return hide(state)
  if (step !== state.step) return state
  if (type === 'step/end' && state.pending.length) return hide(state)
  if (type !== 'tool/result') return state
  const id = message?.toolCallId ?? message?.source?.callId
  const call = state.pending.find(entry => entry.id === id)
  if (!call) return state
  const pending = state.pending.filter(entry => entry !== call)
  const pendingCounts = state.view.pendingCounts.slice()
  pendingCounts[state.view.categories.indexOf(call.kind)]--
  // DSH logs a cancellation as an error result, even for calls that never
  // started. It settles just that call, not necessarily the entire turn.
  const aborted = data.error?.name === 'AbortError' &&
    (data.error.code === 'ABORTED' || data.error.code === 'ABORTED_BEFORE_DISPATCH')
  const cancelled = state.view.cancelled + (aborted ? 1 : 0)
  const failed = state.view.failed + (!aborted && (data.error || message?.isError) ? 1 : 0)
  const graceStartedAt = failed ? null : state.view.graceStartedAt
  return { ...state, pending, view: { ...state.view, pendingCounts, done: state.view.done + 1, failed, cancelled, graceStartedAt } }
}

export const progressProjection = {
  key: PROGRESS_KEY, stateVersion: 11, stateSchema,
  init: (_header, inheritedEventCount = 0) => empty(inheritedEventCount),
  apply: update,
  wire: { viewSchema, view: state => state.view, summary: false },
}
