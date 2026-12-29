// Test-only observer for the isolated headless fixtures. Keep a trace of
// public text vs tool boundaries, never the words or tool arguments.
import { appendFileSync } from 'node:fs'

export const name = 'narration-stream-probe'

export function apply(ctx, { reportFile }) {
  let parent, active
  const report = code => appendFileSync(reportFile, `${code}\n`)
  ctx.on('session/event', (session, { type, data, seq }) => {
    if (!parent && type === 'turn/start') {
      const { parentSession, origin, delegationDepth } = session.header
      if (parentSession == null && origin == null && !(delegationDepth > 0)) parent = session
    }
    if (session !== parent || type !== 'assistant/message') return
    if (!active || active.committed !== undefined || active.turn !== data.turn ||
        active.step !== data.step || data.interrupted || !Number.isSafeInteger(seq)) {
      return report('unexpected commit')
    }
    active.seq = seq
    active.committed = data.message.content.map(block => {
      if (block.type === 'tool-call') return 'C'
      return block.type === 'text' && block.text.trim() ? 'T' : ''
    }).join('')
  })

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!parent || agent.session !== parent) return
    if (frame.type === 'start') {
      if (active) report('overlapping streams')
      active = { id: frame.attemptId, turn: frame.turn, step: frame.step, live: '', text: new Set() }
      return
    }
    if (!active || frame.attemptId !== active.id) return report('unmatched frame')
    if (frame.type === 'chunk') {
      if (active.committed !== undefined) return report('chunk after commit')
      const c = frame.chunk
      // A text block header alone has no words. A whole block may also
      // arrive at close without any preceding text deltas.
      if (c.type === 'block-start' && c.blockType === 'tool-call') active.live += 'C'
      const publicText = c.type === 'text-delta' ? c.text
        : c.type === 'block-end' && c.block.type === 'text' ? c.block.text : ''
      if (publicText.trim() && !active.text.has(c.index)) {
        active.live += c.type === 'text-delta' ? 'T' : 'E'
        active.text.add(c.index)
      }
      return
    }
    if (frame.type === 'end') {
      const outcome = frame.outcome
      if (outcome.kind !== 'committed' || outcome.eventType !== 'assistant/message' ||
          outcome.seq !== active.seq || active.committed === undefined) report('unmatched settlement')
      else report(`${active.live}/${active.committed}`)
      active = undefined
    }
  })
}
