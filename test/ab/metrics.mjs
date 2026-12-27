// Test-only observer, independent of the plugin under evaluation. Never inspect
// reasoning, tool arguments, or results. Emit counts, not transcripts.
function normalise(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '')
}

// All tasks have a single, unambiguous final value. Don't award a point for
// mentioning that value as an intermediate or a rejected alternative.
export function answerMatches(answer, expected) {
  return typeof answer === 'string' && answer.normalize('NFKC').trim() === expected
}

export function observeRun() {
  const seen = new Set()
  let streak = 0
  const stats = { calls: 0, batches: 0, opening: null, silent: 0, longest: 0, notes: 0, repeats: 0, noteChars: 0 }
  return {
    commit(content) {
      let calls = 0
      let before = ''
      for (const block of content) {
        if (block.type === 'tool-call') calls++
        else if (!calls && block.type === 'text') before += block.text
      }
      const value = normalise(before)
      const filler = /^(?:好的?|收到|明白了?|可以|ok(?:ay)?|sure|gotit|understood)?(?:我?继续(?:处理)?|我?正在处理|处理中|现在处理下一部分|请稍候|请稍等(?:一下)?|next|continuing|nowthenextpart|(?:iam|im)?workingonit|pleasewait)?$/u
      const note = /[\p{L}\p{N}]/u.test(value) && (before.trim().length > 128 ||
        before.normalize('NFKC').toLowerCase().replace(/\bi['’]m\b/gu, 'im').split(/[\p{P}\r\n]+/u)
          .some(part => !filler.test(part.replace(/[^\p{L}\p{N}]/gu, ''))))
      if (!calls) {
        if (note) streak = 0
        return
      }
      if (!stats.batches) stats.opening = note
      stats.batches++
      stats.calls += calls
      if (note) {
        stats.noteChars += before.trim().length
        streak = 0
        stats.notes++
        if (seen.has(value)) stats.repeats++
        seen.add(value)
      } else {
        stats.silent++
        stats.longest = Math.max(stats.longest, ++streak)
      }
    },
    snapshot() { return { ...stats } },
  }
}

// The headless runner rolls retries into step_end. Missing usage is unknown,
// not zero. totalTokens may include cached input; never add cache reads twice.
export function totals(steps) {
  const sum = field => steps.length && steps.every(s => Number.isFinite(s?.[field]))
    ? steps.reduce((total, s) => total + s[field], 0) : null
  return { total: sum('totalTokens'), input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadTokens') }
}

export function summarise(rows) {
  // Use the task design for denominators. A model skipping a lookup should
  // never improve its own score by removing the task from the comparison.
  const toolRuns = rows.filter(r => r.requiredCalls > 0)
  const long = toolRuns.filter(r => r.requiredCalls > 2)
  const sum = key => rows.reduce((n, r) => n + r[key], 0)
  return {
    tasks: rows.length, answerMatches: rows.filter(r => r.answerMatch).length,
    callMismatches: rows.filter(r => r.calls !== r.requiredCalls).map(r => r.id),
    openings: [toolRuns.filter(r => r.opening).length, toolRuns.length],
    consecutiveSilence: [long.filter(r => r.longest >= 2).length, long.length],
    insufficientBatches: long.filter(r => r.batches < 2).map(r => r.id),
    repeats: [sum('repeats'), sum('notes')],
    batches: sum('batches'), silentBatches: sum('silent'), noteChars: sum('noteChars'),
    totalTokens: rows.length && rows.every(r => Number.isFinite(r.total)) ? sum('total') : null,
  }
}
