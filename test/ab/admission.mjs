import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

// Test-only: verify the two effective, named contributions on the frozen DSH
// request, before adapter conversion. Never search user or assistant messages
// for instruction fragments. No prompt, conversation or route enters a report.
export function promptLevel(messages, expected) {
  if (!Array.isArray(messages)) return null
  const current = new Map()
  let attributed = false
  for (const message of messages) {
    if (typeof message?.role !== 'string') return null
    if (message.role !== 'system' || message.source?.kind !== 'system-prompt') continue
    const { sections, reset, complete } = message.source
    // A complete preset excludes plugin contributions altogether. It isn't
    // evidence that the control arm ran with the regular prompt minus us.
    if (complete || !Array.isArray(sections)) return null
    if (reset) current.clear()
    attributed = true
    for (const section of sections) {
      if (typeof section?.name !== 'string') return null
      const { name, state, contentIndex } = section
      if (name !== expected.main && name !== expected.tail) continue
      // The control starts fresh. Even a subsequently withdrawn contribution
      // would leave its earlier text or a retirement notice in this request.
      if (!expected.contract) return null
      if (state === 'retired') {
        current.delete(name)
        continue
      }
      if (state !== 'active' || !Number.isSafeInteger(contentIndex) || contentIndex < 0) return null
      if (!Array.isArray(message.content)) return null
      const block = message.content[contentIndex]
      if (block?.type !== 'text' || typeof block.text !== 'string') return null
      current.set(name, block.text.trim())
    }
  }
  if (!attributed || (current.get(expected.main) ?? '') !== expected.contract) return null
  const level = expected.reminders.indexOf(current.get(expected.tail) ?? '')
  return level === -1 ? null : level
}

// All arms run in the same disposable directory. Compare the actual route,
// controls and tool declaration across processes without exporting their values.
function trialKey({ provider, model, reasoningEffort, temperature, maxTokens, stop, tools, toolHistory }) {
  if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim() ||
      !Array.isArray(tools) || tools.length !== 1 || tools[0]?.name !== 'lookup_record') return null
  if (toolHistory !== undefined && (!isDeepStrictEqual(toolHistory?.tools, tools) ||
      !Array.isArray(toolHistory.updates) || toolHistory.updates.length)) return null
  return createHash('sha256').update(process.cwd()).update(JSON.stringify([
    provider, model, reasoningEffort, temperature, maxTokens, stop, tools,
  ])).digest('hex')
}

// Independent oracle for this benchmark only: opening on, threshold one,
// short tasks up to two calls, at most six steps. A third reminder needs
// eight tool batches, which cannot occur here. Do not consult the plugin's
// own tracker to decide which of its rendered reminders should be present.
function cadence() {
  let level = 0, quiet = 0
  return {
    level: () => level,
    advance(before, after) {
      if (level === 2 || before.batches === after.batches) return
      const timely = after.notes > before.notes
      const visible = timely || after.lateOnly > before.lateOnly
      if (visible) quiet = 0
      if (timely || (after.notes > 0 && after.calls <= 2)) return
      if (level === 0) level = 1
      else if (!visible && ++quiet === 3) level = 2
    },
  }
}

// One CLI process runs one root task. Match each terminal attempt to one
// dispatch, so a retry can't count as an additional chance to narrate.
export function observeTrial(ctx, { isLoopRequest, expected, observer, finish }) {
  const policy = cadence()
  let root, key, ended = false, pending = false, invalid = false
  let requests = 0, escalatedRequests = 0, retries = 0, commits = 0
  let escalatedCommits = 0, reminderBatches = 0, reminderNotes = 0
  ctx.on('llm/stream', (options, next) => {
    try {
      if (root && !ended && options.sessionId === root.id && isLoopRequest(options)) {
        if (pending) invalid = true
        pending = true
        requests++
        const level = promptLevel(options.messages, expected)
        const conditions = trialKey(options)
        if (requests === 1) key = conditions
        if (!conditions || conditions !== key || level !== policy.level()) invalid = true
        if (level > 0) escalatedRequests++
      }
    } catch {
      // A failed audit rejects the measurement, never the model call.
      invalid = true
    }
    return next()
  })
  ctx.on('session/event', (session, { type, data }) => {
    if (!root && type === 'turn/start') {
      const { origin, parentSession, delegationDepth } = session.header
      if (origin == null && parentSession == null && !(delegationDepth > 0)) root = session
    }
    if (session !== root || ended) return
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      if (!pending) invalid = true
      pending = false
      if (type === 'assistant/attempt') retries++
      else if (data.interrupted) invalid = true
      else {
        const before = observer.snapshot()
        observer.commit(data.message.content)
        const after = observer.snapshot()
        if (policy.level() > 0) {
          escalatedCommits++
          reminderBatches += after.batches - before.batches
          reminderNotes += after.notes - before.notes
        }
        if (expected.contract) policy.advance(before, after)
        commits++
      }
    } else if (type === 'turn/end') {
      ended = true
      const verified = !invalid && !pending && commits > 0 && requests === commits + retries && data.reason?.kind === 'completed'
      finish(verified ? {
        ...observer.snapshot(), requests, escalatedRequests, retries, commits,
        escalatedCommits, reminderBatches, reminderNotes,
      } : null, key)
    }
  })
}
