// Test-only observer for the isolated headless fixtures. Keep a trace of
// public text vs tool boundaries, never the words or tool arguments.
import { appendFileSync } from 'node:fs'

export const name = 'narration-stream-probe'

export function apply(ctx, { reportFile }) {
  observeStreams(ctx, code => appendFileSync(reportFile, `${code}\n`))
}

// frame.index counts deliveries; chunk.index identifies an interleavable
// content block. Only inspect payloads after establishing a public text type.
function observeBlock(attempt, chunk) {
  if (attempt.finished) return false
  if (chunk?.type === 'usage') return true
  if (chunk?.type === 'finish') {
    attempt.finished = true
    return true
  }
  const index = chunk?.index
  if (!Number.isSafeInteger(index) || index < 0) return false
  let type
  switch (chunk.type) {
    case 'block-start': type = chunk.blockType; break
    case 'block-end': type = chunk.block?.type; break
    case 'tool-call-delta': type = 'tool-call'; break
    case 'text-delta': type = 'text'; break
    case 'reasoning-delta': type = 'reasoning'; break
    default: return false
  }
  if (typeof type !== 'string' || !type) return false
  let block = attempt.blocks.get(index)
  if (!block) {
    block = { type, closed: false, marked: false }
    attempt.blocks.set(index, block)
    if (type === 'tool-call') attempt.live += 'C'
  } else if (block.closed || block.type !== type || chunk.type === 'block-start') {
    return false
  }
  block.closed = chunk.type === 'block-end'
  if (type === 'text' && chunk.type !== 'block-start') {
    const value = block.closed ? chunk.block.text : chunk.text
    if (typeof value !== 'string') return false
    if (!block.marked && value.trim()) {
      attempt.live += block.closed ? 'E' : 'T'
      block.marked = true
    }
  }
  return true
}

// The optional benchmark consumes the markers in memory. It also runs with
// retries, so record failed attempts separately, never as successful batches.
export function observeStreams(ctx, report) {
  let parent, active
  ctx.on('session/event', (session, { type, data, seq }) => {
    if (!parent && type === 'turn/start') {
      const { parentSession, origin, delegationDepth } = session.header
      if (parentSession == null && origin == null && !(delegationDepth > 0)) parent = session
    }
    if (session !== parent) return
    // A child completion can wake this parent a second time. The file-backed
    // fixtures must not pass on a valid first turn and a truncated second one.
    if (type === 'turn/end' && active) return report('unsettled stream')
    if (type !== 'assistant/message' && type !== 'assistant/attempt') return
    if (!active || active.event !== undefined || active.turn !== data.turn ||
        active.step !== data.step || data.interrupted || !Number.isSafeInteger(seq)) {
      return report('unexpected commit')
    }
    active.seq = seq
    active.event = type
    if (type === 'assistant/attempt') return
    active.committed = data.message.content.map(block => {
      if (block.type === 'tool-call') return 'C'
      return block.type === 'text' && block.text.trim() ? 'T' : ''
    }).join('')
  })

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!parent || agent.session !== parent) return
    if (frame.type === 'start') {
      if (active) report('overlapping streams')
      active = { id: frame.attemptId, turn: frame.turn, step: frame.step, live: '', next: 0, finished: false, blocks: new Map() }
      return
    }
    if (!active || frame.attemptId !== active.id) return report('unmatched frame')
    if (frame.type === 'chunk') {
      if (active.event !== undefined) return report('chunk after commit')
      if (frame.index !== active.next || !observeBlock(active, frame.chunk)) return report('invalid stream sequence')
      active.next++
      return
    }
    if (frame.type === 'end') {
      const outcome = frame.outcome
      if (frame.index !== active.next || outcome?.kind !== 'committed' || !active.event || outcome.eventType !== active.event ||
          outcome.seq !== active.seq) report('unmatched settlement')
      // A failed attempt may have thrown before finish. Never score its text.
      else if (active.event === 'assistant/attempt') report('retry')
      else if (!active.finished) report('missing finish')
      else if (active.committed === undefined) report('missing blocks')
      else report(`${active.live}/${active.committed}`)
      active = undefined
    } else report('unexpected frame')
  })
  return () => active === undefined
}
