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

// Independent, whole-clause checks. Never strip digits or the spaces in
// English phrases: “OneMoment” isn't necessarily a request to wait.
function isFiller(part) {
  const words = part.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu, '$1')
    .replace(/^(?:好的?|收到|明白了?|可以|(?:ok(?:ay)?|sure|got it|understood)\b) */u, '')
  return !words || /^(?:我(?:会)?继续(?:处理)?|继续(?:处理)?|我来处理|现在处理下一部分)$/u.test(words) ||
    /^(?:我?正在处理中?|处理中|我还在处理中?|正在进行中)?(?:(?:请您?)?稍(?:等(?:一下|下|片刻|一会儿?)?|候(?:片刻)?))?$/u.test(words) ||
    /^(?:next|continuing|i will continue|now the next part|on it|(?:i am |im )?(?:still )?working on it)$/u.test(words) ||
    /^(?:please wait|(?:one moment|just a moment|hold on|please hold on|please wait a moment)(?: please)?)$/u.test(words)
}

// Score complete clauses, not individual Markdown lines. Work backwards
// through possible word wraps independently of the plugin's stream matcher.
function fillerClause(clause) {
  if (!clause.includes('\n')) return isFiller(clause)
  const lines = clause.split('\n')
  const ends = [lines.length]
  for (let start = lines.length - 1; start >= 0; start--) {
    if (ends.some(end => isFiller(lines.slice(start, end).join(' ')))) ends.push(start)
  }
  return ends.at(-1) === 0
}

function isNote(before) {
  if (!/[\p{L}\p{N}]/u.test(before)) return false
  if (before.trim().length > 128) return true
  const plain = before.normalize('NFKC').toLowerCase().replace(/\r\n?/gu, '\n').replace(/[^\S\n]+/gu, ' ')
  if (/(?:`|^ *~~~)[\s\S]*[\p{L}\p{N}]|[a-z0-9][_*]+[a-z0-9]/mu.test(plain)) return true
  return plain.split(/\n *(?=>|[*+-] )/u).some(block => block.replace(/[*_]+/gu, '')
    .replace(/\bi['’]m\b/gu, 'i am').replace(/\bi['’]ll\b/gu, 'i will')
    .replace(/\b(moment|on) *, *(?:\n *)?(?=please\b)/gu, '$1\n')
    .split(/[\p{P}]+|\n(?: *\n)+/u).some(part => !fillerClause(part)))
}

export function observeRun() {
  const seen = new Set()
  let streak = 0
  const stats = { calls: 0, batches: 0, opening: null, silent: 0, longest: 0, notes: 0, repeats: 0, noteChars: 0,
    noPublicText: 0, fillerOnly: 0, lateOnly: 0 }
  return {
    commit(content) {
      let calls = 0
      // Keep public text on opposite sides of a tool in separate segments.
      const segments = ['']
      for (const block of content) {
        if (block.type === 'tool-call') {
          calls++
          segments.push('')
        } else if (block.type === 'text' && typeof block.text === 'string') segments[calls] += block.text
      }
      const before = segments[0]
      const value = normalise(before)
      const note = isNote(before)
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
        if (segments.slice(1).some(isNote)) stats.lateOnly++
        else if (segments.some(text => text.trim())) stats.fillerOnly++
        else stats.noPublicText++
        stats.longest = Math.max(stats.longest, ++streak)
      }
    },
    snapshot() { return { ...stats } },
  }
}

// Measure transport separately from usefulness. T includes acknowledgements;
// E denotes text first seen at block close. Do not infer a browser paint.
export function deliveryCounts(traces, counts) {
  if (!Array.isArray(traces) || !counts || !counts.commits || traces.length !== counts.requests) return null
  let batches = 0, calls = 0, retries = 0, commits = 0
  let liveBefore = 0, savedBefore = 0, lostBefore = 0, gainedBefore = 0, closeOnlyBefore = 0
  for (const trace of traces) {
    if (trace === 'retry') { retries++; continue }
    if (typeof trace !== 'string' || !/^[TEC]*\/[TC]*$/.test(trace)) return null
    const [live, saved] = trace.split('/')
    const n = saved.split('C').length - 1
    if (live.split('C').length - 1 !== n) return null
    commits++
    if (!n) continue
    batches++
    calls += n
    const before = live.slice(0, live.indexOf('C'))
    const present = saved.startsWith('T')
    if (before) liveBefore++
    if (present) savedBefore++
    if (before && !present) lostBefore++
    if (!before && present) gainedBefore++
    // Mixed E+T has a real non-empty delta before the first call as well.
    if (before && !before.includes('T')) closeOnlyBefore++
  }
  if (batches !== counts.batches || calls !== counts.calls || retries !== counts.retries || commits !== counts.commits) return null
  return { liveBefore, savedBefore, lostBefore, gainedBefore, closeOnlyBefore }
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
  const audited = key => rows.length && rows.every(r => Number.isSafeInteger(r[key])) ? sum(key) : null
  const batches = sum('batches'), notes = sum('notes')
  const first = rows.filter(r => r.batches > 0)
  return {
    tasks: rows.length, answerMatches: rows.filter(r => r.answerMatch).length,
    requests: audited('requests'), escalatedRequests: audited('escalatedRequests'), retries: audited('retries'),
    escalatedCommits: audited('escalatedCommits'),
    afterReminder: [audited('reminderNotes'), audited('reminderBatches')],
    liveTextBeforeTools: [audited('liveBefore'), batches], savedTextBeforeTools: [audited('savedBefore'), batches],
    lostBefore: audited('lostBefore'), gainedBefore: audited('gainedBefore'), closeOnlyBefore: audited('closeOnlyBefore'),
    callMismatches: rows.filter(r => r.calls !== r.requiredCalls).map(r => r.id),
    batchMismatches: rows.filter(r => r.batches !== r.requiredCalls).map(r => r.id),
    openings: [toolRuns.filter(r => r.opening).length, toolRuns.length],
    consecutiveSilence: [long.filter(r => r.longest >= 2).length, long.length],
    insufficientBatches: long.filter(r => r.batches < 2).map(r => r.id),
    beforeTools: [notes, batches],
    betweenBatches: [notes - first.filter(r => r.opening).length, batches - first.length],
    noPublicText: sum('noPublicText'), fillerOnly: sum('fillerOnly'), lateOnly: sum('lateOnly'),
    repeats: [sum('repeats'), notes],
    batches, silentBatches: sum('silent'), noteChars: sum('noteChars'),
    totalTokens: rows.length && rows.every(r => Number.isFinite(r.total)) ? sum('total') : null,
  }
}
