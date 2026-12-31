// Smoke tests for dsh-interim-narration: plugin shape, config validation, the
// prompt section it registers, live settings updates through volatile
// references, and debug-log behavior.
//
// Everything is exercised through lib/core.js, which imports only Node
// builtins: the host-only schemastery `Config` schema is covered by the mock-LLM
// end-to-end run in test/overlay-mock.example.yml.
//
// Run with: node test/smoke.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { observeTrial, promptLevel } from './ab/admission.mjs'
import { answerMatches, deliveryCounts, observeRun, summarise, totals } from './ab/metrics.mjs'
import { apply as attachStreamProbe, observeStreams } from './stream-probe.mjs'
import { progressProjection as progress, inspectStep } from '../lib/progress.js'
import { waits, updates } from './wait-notes.mjs'
import {
  apply,
  inject,
  name,
  resolveConfig,
  plainValues,
  buildSectionText,
  buildPreview,
  analyzeAssistantMessage,
  analyzeUserMessage,
  createNarrationTracker,
  detectLanguage,
  resolveLanguage,
  stripSystemReminders,
  isRuntimeContextMessage,
  DEFAULT_ENFORCE,
  DEFAULT_ESCALATE_AFTER,
  DEFAULT_CONTRACT,
  DEFAULT_ORDER,
  DEFAULT_MAX_SENTENCES,
  DEFAULT_MIN_TOOL_CALLS,
  DEFAULT_STYLE,
  DEFAULT_SUBAGENTS,
  SUBAGENT_MODES,
  isSubagentContext,
  DEFAULT_ANNOUNCE_PLAN,
  DEFAULT_REMINDER,
  DEFAULT_REMINDER_ORDER,
  MAX_TRACKED_SESSIONS,
  REMINDER_SECTION_NAME,
  STYLES,
  SECTION_NAME,
  buildReminderText,
  META_ROUTE,
  PLUGIN,
  VERSION,
  metaHandler,
  readLatestVersion,
} from '../lib/core.js'

/** Minimal stand-in for a Cordis plugin context with a prompt registry. */
import {
  FOLD_PATCH_REPLACEMENTS,
  FOLD_PATCH_ROUTE,
  applyFoldPatch,
  backupPathFor,
  foldPatchHandler,
  foldPatchStatus,
  revertFoldPatch,
  runPatchAction,
} from '../lib/fold-patch.js'

function fakeCtx({ withEvents = true } = {}) {
  const sections = []
  const effectLabels = []
  const listeners = new Map()
  const ctx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec)
        return () => {}
      },
    },
    effect(fn, label) {
      effectLabels.push(label)
      return fn()
    },
  }
  if (withEvents) {
    ctx.on = (event, listener) => {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    }
  }
  return { ctx, sections, effectLabels, listeners }
}

/** Mount with a config and return the main registered section. */
function mount(config, options) {
  const { ctx, sections } = fakeCtx(options)
  apply(ctx, config)
  assert.equal(sections.length, 2, 'expected the main section and the reminder')
  const section = sections.find((candidate) => candidate.name === SECTION_NAME)
  assert.ok(section, 'the main section must be registered')
  return section
}

/** Mount and render the section body as the prompt registry would. */
function render(config, options) {
  const section = mount(config, options)
  assert.equal(typeof section.text, 'function', 'section text must be a lazy function')
  return section.text()
}

/** A volatile reference, as the loader hands it to `apply`. */
function ref(read) {
  return { get: read }
}

const tests = []
function test(title, fn) {
  tests.push({ title, fn })
}

// --- plugin shape ---------------------------------------------------------

test('plugin exports the Cordis shape', () => {
  assert.equal(name, 'interim-narration')
  assert.deepEqual(inject, ['systemPrompt'])
  assert.equal(typeof apply, 'function')
  assert.deepEqual(STYLES, ['concise', 'standard', 'verbose'])
})

test('registers the main section and a reminder with the documented defaults', () => {
  const { ctx, sections, effectLabels } = fakeCtx()
  apply(ctx, {})
  assert.equal(sections.length, 2)
  assert.ok(effectLabels.includes('interim-narration.section()'))
  assert.ok(effectLabels.includes('interim-narration.reminder()'))
  assert.ok(effectLabels.includes('interim-narration.volatile-log'))
  const section = sections.find((candidate) => candidate.name === SECTION_NAME)
  assert.equal(section.name, SECTION_NAME)
  assert.equal(section.order, DEFAULT_ORDER)
  assert.equal(section.interpolate, false)

  const text = section.text()
  assert.match(text, /## 过程叙述/)
  assert.match(text, new RegExp(`1–${DEFAULT_MAX_SENTENCES} 句`))
  assert.match(text, new RegExp(`不超过 ${DEFAULT_MIN_TOOL_CALLS} 次工具调用`))
  assert.match(text, /不要写进思考/)
  assert.match(text, /最终回答/)
  // 0.3.1: the turn must open with the model's understanding and plan.
  assert.match(text, /本轮第一次调用工具前/)
  assert.match(text, /第一步是什么/)
  // The contract must also forbid silent tool chains outright.
  assert.match(text, /硬性要求/)
  assert.match(text, /不允许「工具调用 → 工具调用」全程静默/)
  // A mistake in the template must never leak JS values into the prompt.
  assert.doesNotMatch(text, /\bundefined\b|\bnull\b|\[object Object\]/)
})

// --- live settings updates (volatile references) --------------------------

test('the section body is read lazily from volatile references', () => {
  let style = 'concise'
  let enabled = true
  const section = mount({
    enabled: ref(() => enabled),
    style: ref(() => style),
    maxSentences: ref(() => 4),
  })

  assert.match(section.text(), /1–4 句/)
  assert.match(section.text(), /更简/)

  style = 'verbose'
  assert.match(section.text(), /更详/, 'a style saved in place must change the next render')

  enabled = false
  assert.equal(section.text(), '', 'disabled contributes an empty prompt section')
  enabled = true
  assert.match(section.text(), /## 过程叙述/)
})

test('enabled: false keeps both sections registered (empty bodies)', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(sections.length, 2)
  for (const section of sections) assert.equal(section.text(), '')
})

test('plainValues unwraps volatile references and copies plain fields', () => {
  assert.deepEqual(plainValues(undefined), {})
  assert.deepEqual(plainValues(null), {})
  assert.deepEqual(plainValues([1, 2]), {})
  assert.deepEqual(plainValues({ style: ref(() => 'verbose'), order: 9000, extra: undefined }), {
    style: 'verbose',
    order: 9000,
    extra: undefined,
  })
  // A throwing reference must not break config reading; it acts like an unset field.
  assert.deepEqual(plainValues({ style: { get: () => { throw new Error('boom') } } }), { style: undefined })
})

// --- style presets --------------------------------------------------------

test('style presets pick their sentence budgets', () => {
  assert.equal(resolveConfig({ style: 'concise' }).maxSentences, 2)
  assert.equal(resolveConfig({ style: 'verbose' }).maxSentences, 5)
  assert.equal(resolveConfig({ style: DEFAULT_STYLE }).maxSentences, DEFAULT_MAX_SENTENCES)
})

test('an explicit maxSentences overrides the style budget', () => {
  assert.equal(resolveConfig({ style: 'verbose', maxSentences: 1 }).maxSentences, 1)
  assert.match(render({ style: 'verbose', maxSentences: 2 }), /1–2 句/)
})

test('style changes the guidance line', () => {
  assert.match(render({ style: 'concise' }), /更简/)
  assert.match(render({ style: 'verbose' }), /更详/)
  assert.match(render({ style: 'standard' }), /详略/)
})

// --- toggles --------------------------------------------------------------

test('minToolCalls changes the "simple task" threshold', () => {
  assert.match(render({ minToolCalls: 0 }), /硬性要求：使用工具时/)
  assert.doesNotMatch(render({ minToolCalls: 0 }), /简单任务|超过 0 次/)
  assert.match(render({ minToolCalls: 7 }), /不超过 7 次工具调用/)
  assert.doesNotMatch(buildSectionText(resolveConfig({ minToolCalls: 7 })), /不超过 2 次/)
})

test('reportBlockers and ackSteering can be turned off', () => {
  const on = render({})
  assert.match(on, /失败、受阻或计划变更/)
  assert.match(on, /用户中途插话/)

  const off = render({ reportBlockers: false, ackSteering: false })
  assert.doesNotMatch(off, /失败、受阻或计划变更/)
  assert.doesNotMatch(off, /用户中途插话/)
  // Turning the optional lines off must not damage the rest of the contract.
  assert.match(off, /## 过程叙述/)
  assert.match(off, /最终回答/)
})

test('announcePlan opens the turn with understanding and plan', () => {
  const text = render({})
  assert.match(text, /本轮第一次调用工具前，先用 1–2 句正文开场/)
  assert.match(text, /不要只复述用户的话/)
  assert.match(text, /第一步是什么/)
})

test('the opening survives the simple-task shortcut', () => {
  // The user asked for the opening on every turn, so `minToolCalls` may only
  // waive the middle notes.
  const text = render({ minToolCalls: 10 })
  assert.match(text, /不超过 10 次工具调用.*省略中间叙述，但开场仍要保留/)
  assert.match(text, /本轮第一次调用工具前，先用 1–2 句正文开场/)
})

test('announcePlan: false drops only the opening lines', () => {
  const off = render({ announcePlan: false })
  assert.doesNotMatch(off, /本轮第一次调用工具前|调用任何工具之前|正文开场/)
  assert.doesNotMatch(off, /不要只复述用户的话/)
  // Without the opening, the simple-task shortcut goes back to "no narration".
  assert.match(off, /直接给最终回答，不必叙述/)
  // The rest of the contract stays intact, without double blank lines.
  assert.match(off, /## 过程叙述/)
  assert.match(off, /每批工具调用结束后/)
  assert.doesNotMatch(off, /\n\n\n/)
  assert.ok(off.trim().length > 200)
})

test('a short reminder sits near the end of the system prompt', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, {})
  const reminder = sections.find((candidate) => candidate.name === REMINDER_SECTION_NAME)
  assert.ok(reminder, 'reminder section must be registered')
  assert.equal(reminder.order, DEFAULT_REMINDER_ORDER)
  assert.ok(reminder.order > DEFAULT_ORDER, 'the reminder must come after the main contract')
  assert.equal(reminder.interpolate, false)
  const text = reminder.text()
  assert.match(text, /## 过程叙述提醒/)
  assert.match(text, /调用第一个工具之前/)
  assert.match(text, /在批次间用 1–3 句正文交代新进展和下一步/)
  assert.match(text, /完成就直接给答案/)
})

test('the reminder follows announcePlan, language and its own toggle', () => {
  assert.doesNotMatch(buildReminderText(resolveConfig({ announcePlan: false })), /调用第一个工具之前|第一步|开场/)
  assert.match(buildReminderText(resolveConfig({ language: 'en' })), /## Narration reminder/)
  assert.match(buildReminderText(resolveConfig({ language: 'en' })), /report new progress.*between batches/)

  const { ctx, sections } = fakeCtx()
  apply(ctx, { reminder: false })
  const reminder = sections.find((candidate) => candidate.name === REMINDER_SECTION_NAME)
  assert.equal(reminder.text(), '', 'reminder: false must empty the second section')
})

test('the English contract also forbids silent tool chains', () => {
  assert.match(render({ language: 'en' }), /Hard requirement/)
  assert.match(render({ language: 'en' }), /never chain tool calls in complete silence/)
})

test('the English contract also opens with the plan', () => {
  assert.match(render({ language: 'en' }), /before the first tool call open with 1–2 sentences/)
  assert.doesNotMatch(
    render({ language: 'en', announcePlan: false }),
    /before the first tool call/i,
  )
})

test('both languages and both contracts respect direct answers, a one-sentence cap and disabled openings', () => {
  for (const contract of ['full', 'compact']) for (const language of ['en', 'zh']) {
    for (const announcePlan of [true, false]) {
      const cfg = resolveConfig({ contract, language, announcePlan, maxSentences: 1 })
      const { text, reminder } = buildPreview(cfg, { silentSteps: 4 })
      assert.doesNotMatch(text + reminder, /1–\d|每次调用工具之前|before each further tool call/i)
      assert.match(text, /不用工具就直接回答|Without tools, answer directly/)
      assert.match(text, /最终回答.*不再重复|最终回答.*再说一遍|final answer.*(?:never restate|does not repeat)/i)
      assert.match(reminder, /1 句正文交代|one sentence of plain text/)
      assert.match(reminder, /只剩最终回答时跳过|ready to answer/)
      assert.equal(/本轮第一次调用工具前|before the first tool call/i.test(text), announcePlan)
      assert.equal(/调用第一个工具之前|before the first tool call/i.test(reminder), announcePlan)
    }
  }
})

test('the main instructions and every reminder ask for public prose in the same response as the tools', () => {
  for (const language of ['zh', 'en']) for (const contract of ['full', 'compact']) {
    const zh = language === 'zh'
    const policy = resolveConfig({ language, contract, liveProgress: false })
    const prompt = buildSectionText(policy)
    assert.match(prompt, zh ? /同一次回复.*先.*正文.*再.*工具/ : /same response.*text.*then.*tool/i)
    assert.match(prompt, zh ? /不.*工具参数/ : /not.*tool arguments/i)
    assert.match(prompt, zh ? /不要.*标签/ : /no.*labels/i)
    for (const silentSteps of [0, 1, 4]) {
      const reminder = buildReminderText(policy, { silentSteps })
      assert.match(reminder, zh ? /先发.*正文.*再调用工具/ : /send.*text.*then call.*tool/i)
      if (silentSteps === 1) assert.match(reminder, zh ? /结果、阻碍或下一步/ : /result, blocker or next step/i)
      assert.doesNotMatch(reminder, /<\/?(?:think|commentary)>|\b(?:reasoning_content|tool_calls)\b/)
    }
    assert.deepEqual(buildPreview(policy), buildPreview(resolveConfig({ language, contract, liveProgress: true })))
  }
})

test('count the upcoming batch before calling, without requiring a note before a direct answer', () => {
  for (const language of ['zh', 'en']) for (const contract of ['full', 'compact']) {
    const zh = language === 'zh'
    for (const minToolCalls of [0, 1, 2, 10]) {
      const config = { language, contract, minToolCalls, announcePlan: false, maxSentences: 1 }
      const { text, reminder } = buildPreview(resolveConfig(config))
      const gate = zh ? `算上下一批，本轮累计超过 ${minToolCalls} 次` : `this turn's total above ${minToolCalls} tool call`
      for (const section of [text, reminder]) {
        assert.equal(section.includes(gate), minToolCalls > 0, `${language} limit=${minToolCalls}`)
        assert.doesNotMatch(section, /超过 0 次|above 0 tool|第一步|first tool call|1–1/)
        assert.match(section, zh ? /完成就直接给答案/ : /when done, (?:answer|give the answer) directly/i)
      }
      const quiet = buildPreview(resolveConfig({ ...config, reminder: false }))
      assert.equal(quiet.text, text)
      assert.equal(quiet.reminder, '')
    }
  }
})

// --- dynamic reminder (session events) ------------------------------------

test('analyzeAssistantMessage separates narration from tool calls', () => {
  assert.deepEqual(analyzeAssistantMessage({ content: [{ type: 'text', text: 'done' }] }), {
    hasText: true,
    toolCalls: 0,
  })
  assert.deepEqual(analyzeAssistantMessage({ content: [{ type: 'tool-call', id: 't1', name: 'read' }] }), {
    hasText: false,
    toolCalls: 1,
  })
  // Whitespace-only text is not narration.
  assert.deepEqual(analyzeAssistantMessage({ content: [{ type: 'text', text: '  ' }, { type: 'tool-call' }] }), {
    hasText: false,
    toolCalls: 1,
  })
  // Reasoning blocks are not narration (the user cannot see them).
  assert.deepEqual(analyzeAssistantMessage({ content: [{ type: 'reasoning', text: 'hmm' }] }), {
    hasText: false,
    toolCalls: 0,
  })
  assert.deepEqual(analyzeAssistantMessage(undefined), { hasText: false, toolCalls: 0 })
})

test('the tracker counts silent tool steps and resets on turn/start', () => {
  const tracker = createNarrationTracker()
  const session = { id: 's1' }
  assert.equal(tracker.keyOf(session), 's1')
  assert.equal(tracker.keyOf('s1'), 's1')
  assert.equal(tracker.keyOf(undefined), undefined)
  assert.equal(tracker.silentSteps(session), 0)

  tracker.observe(session, { type: 'turn/start', data: { turn: 1 } })
  tracker.observe(session, {
    type: 'assistant/message',
    data: { step: 1, message: { content: [{ type: 'tool-call', id: 'a' }] } },
  })
  assert.equal(tracker.silentSteps(session), 1)
  tracker.observe(session, {
    type: 'assistant/message',
    data: { step: 2, message: { content: [{ type: 'tool-call', id: 'b' }] } },
  })
  assert.equal(tracker.silentSteps(session), 2)

  // A narrated step clears the streak.
  tracker.observe(session, {
    type: 'assistant/message',
    data: { step: 3, message: { content: [{ type: 'text', text: 'found it' }, { type: 'tool-call', id: 'c' }] } },
  })
  assert.equal(tracker.silentSteps(session), 0)

  // A final answer (no tool calls) does not count at all.
  tracker.observe(session, {
    type: 'assistant/message',
    data: { step: 4, message: { content: [{ type: 'text', text: 'all done' }] } },
  })
  assert.equal(tracker.silentSteps(session), 0)
  assert.equal(tracker.silentSteps({ id: 'other' }), 0)
})

test('a silent tool step escalates the next reminder', () => {
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, {})
  const reminder = sections.find((candidate) => candidate.name === REMINDER_SECTION_NAME)
  const onSessionEvent = listeners.get('session/event')
  assert.equal(typeof onSessionEvent, 'function', 'plugin must track session events')
  const session = { id: 's1' }

  // Nothing silent yet: base reminder.
  assert.doesNotMatch(reminder.text({ agent: { session } }), /注意：最近一轮出现过/)

  onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
  onSessionEvent(session, {
    type: 'assistant/message',
    data: { step: 1, message: { content: [{ type: 'tool-call', id: 'a' }] } },
  })
  // The next model request sees the latched escalation line.
  assert.match(reminder.text({ agent: { session } }), /注意：最近一轮出现过/)

  // Further silent steps must not rewrite the reminder, so the prompt cache
  // stays reusable while the streak continues.
  const escalated = reminder.text({ agent: { session } })
  onSessionEvent(session, {
    type: 'assistant/message',
    data: { step: 2, message: { content: [{ type: 'tool-call', id: 'b' }, { type: 'reasoning', text: 'x' }] } },
  })
  assert.equal(
    reminder.text({ agent: { session } }),
    escalated,
    'the escalation text must stay identical while the streak continues',
  )

  // Speaking does not rewrite the reminder mid-turn: the line stays latched for
  // the rest of the turn so the prompt cache is not invalidated again.
  onSessionEvent(session, {
    type: 'assistant/message',
    data: { step: 3, message: { content: [{ type: 'text', text: 'read two files' }, { type: 'tool-call', id: 'c' }] } },
  })
  assert.equal(reminder.text({ agent: { session } }), escalated, 'a narrated step keeps the latched line')

  // The next turn starts clean once the model spoke during the previous one.
  onSessionEvent(session, {
    type: 'assistant/message',
    data: { step: 4, message: { content: [{ type: 'tool-call', id: 'd' }] } },
  })
  onSessionEvent(session, { type: 'turn/start', data: { turn: 2 } })
  assert.doesNotMatch(reminder.text({ agent: { session } }), /注意：最近一轮出现过/)
})

test('a mid-turn mount counts the first committed silent step before the next pre-step', () => {
  const tracker = createNarrationTracker()
  const send = (type, turn, step) => tracker.observe('resume', { type, data: {
    turn, step, message: { content: [{ type: 'tool-call' }] },
  } }, resolveConfig({ escalateAfter: 2 }))
  send('assistant/message', 3, 7)
  send('agent/pre-step', 3, 8)
  assert.equal(tracker.silentSteps('resume'), 1)
  send('assistant/message', 3, 8)
  send('assistant/message', 3, 8)
  send('assistant/message', 2, 10)
  assert.equal(tracker.escalationSteps('resume'), 2)
  send('assistant/attempt', 4, 1)
  send('agent/pre-step', 4, 1)
  assert.equal(tracker.state('resume').attempts, 1)
  assert.equal(tracker.escalationSteps('resume'), 0)
  send('assistant/message', 4, 1)
  assert.equal(tracker.silentSteps('resume'), 1)
})

test('prolonged silence gets one follow-up, not a new reminder on every call', () => {
  for (const language of ['zh', 'en']) for (const escalateAfter of [1, 3, 5]) {
    const options = { language, escalateAfter }
    const p = narrationProbe(options)
    const base = p.reminder()
    let last = base
    const changes = []
    for (let i = 1; i <= 20; i++) {
      p.step(i, 4)
      const text = p.reminder()
      if (text !== last) changes.push(i)
      assert.equal(text, buildReminderText(resolveConfig(options), { silentSteps: i, toolCalls: i * 4 }))
      last = text
    }
    assert.deepEqual(changes, [escalateAfter, escalateAfter + 3])
    p.step(21, 1, 'Checked the totals.')
    assert.equal(p.reminder(), last)
    p.emit('turn/start', { turn: 2 })
    assert.equal(p.reminder(), base)
  }
  for (const flags of [{ reminder: false }, { enforce: false }, { enabled: false }]) {
    const p = narrationProbe(flags)
    const initial = p.reminder()
    for (let i = 1; i <= 20; i++) p.step(i, 1)
    assert.equal(p.reminder(), initial)
  }
})

test('only consecutive batches without visible progress count toward the second reminder', () => {
  for (const threshold of [1, 5]) {
    const p = narrationProbe({ escalateAfter: threshold })
    for (let i = 1; i <= threshold; i++) p.step(i, 1)
    const first = p.reminder()
    assert.match(first, /最近一轮出现过/)
    p.step(threshold + 1, 1)
    p.step(threshold + 2, 1)
    p.emit('assistant/message', { step: threshold + 3, message: { content: [
      { type: 'tool-call' }, { type: 'text', text: '刚核过 8 条，3 条缺金额。' },
    ] } })
    assert.equal(p.reminder(), first, 'a late but visible result interrupts the countdown')
    p.step(threshold + 4, 1)
    p.step(threshold + 5, 1)
    assert.equal(p.reminder(), first)
    p.step(threshold + 6, 1, '我继续。\n正在处理。')
    assert.match(p.reminder(), /进度检查：/)
  }
})

test('preview distinguishes the same total with early and late parallel calls', () => {
  const config = resolveConfig({ announcePlan: false, minToolCalls: 2, escalateAfter: 1 })
  for (const calls of [[1, 1, 1, 3], [3, 1, 1, 1]]) {
    const p = narrationProbe(config)
    calls.forEach((count, index) => p.step(index + 1, count))
    assert.equal(p.reminder().includes('进度检查：'), calls[0] === 3)
    assert.equal(buildReminderText(config, {
      silentSteps: 4, toolCalls: 6, callsBeforeLastThree: calls[0],
    }), p.reminder())
  }
})

test('short-task exemptions and an intervening note cannot trigger the follow-up early', () => {
  const p = narrationProbe({ announcePlan: false, minToolCalls: 5 })
  const base = p.reminder()
  for (let i = 1; i <= 5; i++) p.step(i, 1)
  assert.equal(p.reminder(), base)
  p.step(6, 1)
  const first = p.reminder()
  assert.notEqual(first, base)
  assert.equal(first, buildReminderText(resolveConfig({ announcePlan: false, minToolCalls: 5 }), { silentSteps: 6 }))
  p.step(7, 1)
  p.step(8, 1, '已核对两批。')
  p.step(9, 1)
  p.step(10, 1)
  assert.equal(p.reminder(), first)
  p.step(11, 1)
  assert.notEqual(p.reminder(), first)
})

function narrationProbe(config = {}) {
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, config)
  const session = { id: 'cadence' }
  const emit = (type, data) => listeners.get('session/event')(session, { type, data })
  emit('turn/start', { turn: 1 })
  return {
    emit,
    step(step, count, text = '') {
      const calls = Array.from({ length: count }, () => ({ type: 'tool-call' }))
      emit('assistant/message', { step, message: { content: [{ type: 'text', text }, ...calls] } })
    },
    reminder: () => sections[1].text({ session }),
  }
}

// A prompt preview or a rejected proposal is not a delivered reminder. Drive
// the named, committed section just as DSH does before the assistant responds.
function recoveryProbe(config = {}) {
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, config)
  const modelSelection = { provider: 'local', model: 'probe' }
  const session = { id: 'resume', requestContext: () => ({ ...modelSelection, systemPromptUpdate: 'in-history' }) }
  const emit = (type, data) => listeners.get('session/event')(session, { type, data: { turn: 1, ...data } })
  const reminder = (selection = modelSelection) => sections[1].text({ session, modelSelection: selection })
  const admit = (step, text, overrides = {}) => emit('system/message', { step, message: {
    role: 'system', source: { kind: 'system-prompt', sections: [
      { name: REMINDER_SECTION_NAME, state: 'active', contentIndex: 1, ...overrides },
    ] }, content: [{ type: 'text', get text() { throw new Error('unrelated instruction') } },
      { type: 'text', text: text.trim() }],
  } })
  const step = (index, text = '', count = 1, extra = {}) => emit('assistant/message', {
    step: index, message: { content: [{ type: 'text', text }, ...Array.from({ length: count }, () => ({ type: 'tool-call' }))] },
    ...extra,
  })
  emit('turn/start', {})
  for (let i = 1; i <= 4; i++) step(i)
  return { session, emit, reminder, admit, step, second: reminder() }
}

test('a committed follow-up, real tool note and renewed silence can earn one last reminder', () => {
  for (const language of ['zh', 'en']) {
    const p = recoveryProbe({ language })
    assert.match(p.second, /进度检查：|Progress check:/)
    p.admit(5, p.second)
    p.step(5, '已检查 4 条，接下来查剩余记录。')
    p.step(6, '', 4)
    p.step(6, '', 4) // replay
    p.emit('assistant/attempt', { step: 7 })
    p.step(7, '', 1, { interrupted: true })
    p.step(7, '我正在处理。')
    assert.equal(p.reminder(), p.second)
    p.step(8)
    const last = p.reminder()
    assert.match(last, language === 'zh' ? /进展接续：/ : /Progress update:/)
    assert.equal(p.reminder(), last, 'repeated assembly does not spend the reminder')
    assert.equal(p.reminder({ provider: 'other', model: 'probe' }), p.second, 'uncommitted preview cannot latch')
    p.admit(9, last)
    p.session.requestContext = () => { throw new Error('must not recheck a committed level') }
    for (let i = 9; i <= 100; i++) {
      p.step(i, i % 10 === 0 ? '已查完一组。' : '')
      assert.equal(p.reminder(), last)
    }
    p.emit('turn/start', { turn: 2 })
    assert.equal(p.reminder(), buildReminderText(resolveConfig({ language })))
  }
})

test('no extra update for an uninterrupted streak, uncommitted prompts, filler, or a standalone answer', () => {
  for (const kind of ['silent', 'preview', 'retired', 'unrelated', 'wrong-block', 'ack', 'standalone', 'interrupted']) {
    const p = recoveryProbe()
    if (kind !== 'preview') p.admit(5, p.second, kind === 'retired' ? { state: 'retired' } :
      kind === 'unrelated' ? { name: 'not-this-plugin' } : kind === 'wrong-block' ? { contentIndex: 5 } : {})
    p.step(5, kind === 'silent' ? '' : kind === 'ack' ? "I'm working on it." : '已有 2 条结果。',
      kind === 'standalone' ? 0 : 1, { interrupted: kind === 'interrupted' })
    for (let i = 6; i <= 20; i++) {
      p.step(i)
      assert.equal(p.reminder(), p.second, kind)
    }
  }
})

test('after recovery only quiet batches beyond the short-task limit count, including parallel calls', () => {
  for (const calls of [1, 6]) {
    const p = recoveryProbe({ minToolCalls: 10 })
    p.admit(5, p.second)
    p.step(5, '前四批已返回。')
    p.step(6, '', calls)
    // One call per batch exceeds 10 at step 11, six together at step 6.
    const due = calls === 1 ? 13 : 8
    for (let i = 7; i <= due; i++) {
      assert.equal(p.reminder(), p.second, `too early before batch ${i}`)
      p.step(i)
    }
    assert.match(p.reminder(), /进展接续：/)
  }
})

test('paused batches cannot splice a renewal streak or unset an admitted final reminder', () => {
  for (const flag of ['enabled', 'reminder', 'enforce']) {
    const config = { [flag]: true }
    const p = recoveryProbe(config)
    p.admit(5, p.second)
    p.step(5, '前四批已返回。')
    p.step(6)
    p.step(7)
    config[flag] = false
    p.step(8, '已核对第八批。')
    config[flag] = true
    for (let i = 9; i <= 12; i++) {
      p.step(i)
      assert.equal(p.reminder(), p.second, flag)
    }
    p.step(13, '找到两处变更。')
    for (let i = 14; i <= 16; i++) p.step(i)
    const last = p.reminder()
    assert.match(last, /进展接续：/)
    p.admit(17, last)
    config[flag] = false
    p.step(17)
    config[flag] = true
    assert.equal(p.reminder(), last)
  }
})

test('renewal requires matching incremental route evidence and never delays a reply', () => {
  const p = recoveryProbe()
  p.admit(5, p.second)
  p.step(5, '已对照 3 份数据。')
  p.step(6)
  p.step(7)
  p.emit('assistant/message', { step: 8, message: { content: [{ type: 'tool-call' }, { type: 'text', text: '第 4 份有差异。' }] } })
  p.step(9)
  p.step(10)
  assert.equal(p.reminder(), p.second, 'a late visible update restarts the count')
  p.step(11)
  const route = p.session.requestContext
  for (const selected of [null, {}, { provider: 'other', model: 'probe' }, { provider: 'local', model: 'changed' }]) {
    assert.equal(p.reminder(selected), p.second)
  }
  for (const missing of [undefined, () => undefined, () => ({}), () => { throw new Error('offline') },
    () => ({ provider: 'local', model: 'probe' }), () => ({ ...route(), systemPromptUpdate: 'unknown' })]) {
    p.session.requestContext = missing
    assert.equal(p.reminder(), p.second)
  }
  p.session.requestContext = route
  assert.match(p.reminder(), /进展接续：/)
  p.step(12)
  assert.equal(p.reminder(), p.second, 'do not revive a skipped update on a subsequent route')
})

test('only substantive text before the first tool is an opening; answers are not tool progress', () => {
  const tool = { type: 'tool-call', name: 'read' }
  const text = text => ({ type: 'text', text })
  for (const [content, opened] of [
    [[text('先核对金额。'), tool], true],
    [[text('好的。'), text('先核对金额。'), tool], true],
    [[text('好'), text('的。'), tool], false],
    [[text('好的！我继续。'), tool], false],
    [[text('OK，'), tool], false],
    [[text('……'), tool], false],
    [[text('好的，已核对金额。'), tool], true],
    [[text('差 2 元。'), tool], true],
    [[text('OK!'), tool], false],
    [[text('OK，先查合同。'), tool], true],
    [[tool, text('再看发票。')], false],
    [[{ type: 'reasoning', text: 'not visible' }, tool], false],
  ]) {
    const t = createNarrationTracker()
    const cfg = resolveConfig({})
    const step = (step, blocks) => t.observe('opening', { type: 'assistant/message', data: { step, message: { content: blocks } } }, cfg)
    step(1, content)
    assert.equal(t.state('opening').opened, opened, JSON.stringify(content))
    assert.equal(t.escalationSteps('opening'), opened ? 0 : 1)
    step(2, [text('金额相符。')])
    assert.equal(t.state('opening').narratedSteps, Number(opened))
    assert.equal(t.state('opening').toolSteps, 1)
    assert.equal(t.silentSteps('opening'), 0)
    assert.equal(t.escalationSteps('opening'), opened ? 0 : 1, 'a latched reminder stays stable until the next turn')
  }
  const direct = createNarrationTracker()
  direct.observe('plain', { type: 'assistant/message', data: { message: { content: [text('答案是 42。')] } } })
  assert.equal(direct.state('plain').narratedSteps, 0)
  assert.equal(direct.state('plain').toolSteps, 0)
})

test('standalone text breaks a silence streak when steering continues the same turn', () => {
  const p = narrationProbe({ escalateAfter: 2 })
  const base = p.reminder()
  p.step(1, 1)
  p.step(2, 0, '第一份金额一致。')
  p.emit('user/message', { content: '也查第二份。' })
  p.step(3, 2)
  assert.equal(p.reminder(), base)
  p.step(4, 1)
  assert.notEqual(p.reminder(), base)
})

test('short tasks respect the opening switch, and multiple calls in a batch count separately', () => {
  const p = narrationProbe({ announcePlan: false, minToolCalls: 2 })
  const base = p.reminder()
  p.step(1, 2)
  p.step(1, 2) // replay
  assert.equal(p.reminder(), base)
  p.step(2, 1)
  assert.match(p.reminder(), /最近一轮出现过/)
  const single = narrationProbe({ announcePlan: false, minToolCalls: 0 })
  single.step(1, 1)
  assert.match(single.reminder(), /最近一轮出现过/)
})

test('an announced short task needs no extra narration; crossing the limit with text is not a missed note', () => {
  const p = narrationProbe()
  const base = p.reminder()
  p.step(1, 1, '先看配置。')
  p.step(2, 1)
  assert.equal(p.reminder(), base)
  p.step(3, 2, '已定位配置，接下来核对结果。')
  assert.equal(p.reminder(), base)
  p.step(4, 1)
  assert.match(p.reminder(), /最近一轮出现过/)
})

test('one note covers a parallel batch which takes a short task from one to three calls', () => {
  for (const speak of [true, false]) {
    const p = narrationProbe()
    const base = p.reminder()
    p.step(1, 1, '先查发票编号。')
    assert.equal(p.reminder(), base)
    p.step(2, 2, speak ? '查到两张发票，接下来一起核对金额。' : '')
    assert.equal(p.reminder() === base, speak)
  }
})

test('parallel tools count as a single silent step, and a cancelled turn never nags the next user', () => {
  const p = narrationProbe({ announcePlan: false, minToolCalls: 2, escalateAfter: 2 })
  const base = p.reminder()
  p.step(1, 4)
  assert.equal(p.reminder(), base)
  p.step(2, 1)
  assert.match(p.reminder(), /最近一轮出现过/)
  p.emit('turn/end', { turn: 1, reason: 'cancelled' })
  p.emit('turn/start', { turn: 2 })
  assert.equal(p.reminder(), base)
})

test('silent work while narration is disabled cannot escalate immediately after enabling', () => {
  const config = { enabled: false }
  const p = narrationProbe(config)
  p.step(1, 4)
  assert.equal(p.reminder(), '')
  config.enabled = true
  assert.doesNotMatch(p.reminder(), /最近一轮出现过/)
  p.step(2, 1)
  assert.match(p.reminder(), /最近一轮出现过/)
})

test('enforce: false and escalateAfter keep the reminder static', () => {
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, { enforce: false })
  const reminder = sections.find((candidate) => candidate.name === REMINDER_SECTION_NAME)
  const emit = listeners.get('session/event')
  const session = { id: 's1' }
  emit(session, {
    type: 'assistant/message',
    data: { step: 1, message: { content: [{ type: 'tool-call', id: 'a' }] } },
  })
  assert.doesNotMatch(reminder.text({ agent: { session } }), /注意：最近一轮出现过/)

  const second = fakeCtx()
  apply(second.ctx, { escalateAfter: 2 })
  const harder = second.sections.find((candidate) => candidate.name === REMINDER_SECTION_NAME)
  const emit2 = second.listeners.get('session/event')
  emit2(session, {
    type: 'assistant/message',
    data: { step: 1, message: { content: [{ type: 'tool-call', id: 'a' }] } },
  })
  assert.doesNotMatch(harder.text({ agent: { session } }), /注意：最近一轮出现过/, 'threshold 2 tolerates one silent step')
  emit2(session, {
    type: 'assistant/message',
    data: { step: 2, message: { content: [{ type: 'tool-call', id: 'b' }] } },
  })
  assert.match(harder.text({ agent: { session } }), /注意：最近一轮出现过/)
})

test('fixed prompts keep both sections stable across languages, silent steps and turns', () => {
  for (const language of ['zh', 'en', ' zh-Hans ', 'en-US']) {
    const { ctx, sections, listeners } = fakeCtx()
    apply(ctx, { language, enforce: false })
    const session = { id: 'fixed-prompt' }
    const emit = (type, data) => listeners.get('session/event')(session, { type, data })
    const render = () => sections.map(s => s.text({ agent: { session } }))
    const original = render()
    assert.ok(original.every(Boolean), 'a fixed prompt still includes the static end reminder')
    assert.match(original[1], language.startsWith('en') ? /## Narration reminder/ : /## 过程叙述提醒/)
    for (const [i, text] of ['请检查数据。', 'Please check the data.'].entries()) {
      emit('turn/start', { turn: i + 1 })
      emit('user/message', { message: { role: 'user', content: text } })
      assert.deepEqual(render(), original)
      for (let step = 1; step <= 11; step++) {
        emit('assistant/message', { step, message: { content: [{ type: 'tool-call', name: 'read' }] } })
        assert.deepEqual(render(), original)
      }
    }
  }
})

test('the escalation line follows the reminder language and stays identical', () => {
  const en = resolveConfig({ language: 'en' })
  assert.doesNotMatch(buildReminderText(en, { silentSteps: 0 }), /called a tool without any narration/)
  const once = buildReminderText(en, { silentSteps: 1 })
  const twice = buildReminderText(en, { silentSteps: 2 })
  assert.match(once, /called a tool without any narration/)
  assert.equal(once, twice, 'the escalation must not change while the streak continues')
  assert.match(buildReminderText(resolveConfig({}), { silentSteps: 1 }), /注意：最近一轮出现过/)
})

test('a reminder text function with no session argument stays static', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, {})
  const reminder = sections.find((candidate) => candidate.name === REMINDER_SECTION_NAME)
  assert.doesNotMatch(reminder.text(), /没有过程叙述/)
  assert.doesNotMatch(reminder.text({}), /没有过程叙述/)
})

// --- language / overrides -------------------------------------------------

test('language: en and order are applied', () => {
  const section = mount({ language: 'en', order: 1234 })
  assert.equal(section.order, 1234)
  const text = section.text()
  assert.match(text, /## Interim narration/)
  assert.match(text, /1–3 sentences/)
  assert.match(text, /never inside reasoning/)
})

test('text overrides the built-in wording, extra is appended', () => {
  assert.equal(render({ text: 'Always narrate.', extra: 'Extra rule.' }), 'Always narrate.\nExtra rule.\n')
})

test('an empty text field still uses the built-in wording', () => {
  // The host schema defaults `text` to ''; that must not blank the section.
  assert.match(render({ text: '' }), /## 过程叙述/)
  assert.match(render({ text: '   ' }), /## 过程叙述/)
})

test('extra is appended to the built-in wording too', () => {
  const text = render({ extra: '自定义要求。' })
  assert.match(text, /## 过程叙述/)
  assert.ok(text.trimEnd().endsWith('自定义要求。'))
})

// --- config validation ----------------------------------------------------

test('resolveConfig fills defaults', () => {
  assert.deepEqual(resolveConfig(undefined), {
    enabled: true,
    liveProgress: true,
    longWaitProgress: false,
    order: DEFAULT_ORDER,
    style: DEFAULT_STYLE,
    contract: DEFAULT_CONTRACT,
    maxSentences: DEFAULT_MAX_SENTENCES,
    minToolCalls: DEFAULT_MIN_TOOL_CALLS,
    language: 'auto',
    reportBlockers: true,
    ackSteering: true,
    announcePlan: DEFAULT_ANNOUNCE_PLAN,
    reminder: DEFAULT_REMINDER,
    enforce: DEFAULT_ENFORCE,
    escalateAfter: DEFAULT_ESCALATE_AFTER,
    subagents: DEFAULT_SUBAGENTS,
    text: undefined,
    extra: undefined,
    debug: false,
    logFile: '',
    foldPatchAsar: undefined,
  })
})

test('subagent sessions can be skipped without muting the main agent', () => {
  assert.deepEqual(SUBAGENT_MODES, ['inherit', 'skip'])
  const main = { agent: { session: { header: { id: 'main' } } } }
  const child = {
    agent: {
      session: {
        header: { id: 'child', parentSession: 'main', origin: 'subagent', delegationDepth: 1 },
      },
    },
  }
  const fallback = { agent: { session: { parentSessionId: 'main' } } }

  assert.equal(isSubagentContext(undefined), false)
  assert.equal(isSubagentContext({}), false)
  assert.equal(isSubagentContext(main), false)
  assert.equal(isSubagentContext(child), true)
  assert.equal(isSubagentContext(fallback), true)

  const skip = fakeCtx()
  apply(skip.ctx, { subagents: 'skip' })
  const [section, reminder] = skip.sections
  assert.equal(section.text(child), '')
  assert.equal(reminder.text(child), '')
  assert.match(section.text(main), /## 过程叙述/)
  assert.match(reminder.text(main), /## 过程叙述提醒/)
  assert.equal(section.text({ session: child.agent.session }), '')
  for (const origin of ['rewind', 'side']) {
    const other = { session: { header: { origin, parentSession: 'main' } } }
    assert.match(section.text(other), /## 过程叙述/)
    assert.match(reminder.text(other), /## 过程叙述提醒/)
  }

  const inherit = fakeCtx()
  apply(inherit.ctx, {})
  assert.match(inherit.sections[0].text(child), /## 过程叙述/)
})

test('resolveConfig rejects bad values', () => {
  const bad = [
    [[], /config must be a mapping\/object/],
    [{ enabled: 'yes' }, /config\.enabled/],
    [{ liveProgress: 'yes' }, /config\.liveProgress/],
    [{ longWaitProgress: 1 }, /config\.longWaitProgress/],
    [{ order: Number.NaN }, /config\.order/],
    [{ order: Infinity }, /config\.order/],
    [{ style: 'fancy' }, /config\.style/],
    [{ maxSentences: -1 }, /config\.maxSentences/],
    [{ maxSentences: 11 }, /config\.maxSentences/],
    [{ maxSentences: 2.5 }, /config\.maxSentences/],
    [{ minToolCalls: -1 }, /config\.minToolCalls/],
    [{ minToolCalls: 101 }, /config\.minToolCalls/],
    [{ minToolCalls: 1.5 }, /config\.minToolCalls/],
    [{ language: ' ' }, /config\.language/],
    [{ reportBlockers: 1 }, /config\.reportBlockers/],
    [{ ackSteering: 'no' }, /config\.ackSteering/],
    [{ announcePlan: 'yes' }, /config\.announcePlan/],
    [{ contract: 'fancy' }, /config\.contract/],
    [{ reminder: 'yes' }, /config\.reminder/],
    [{ enforce: 'on' }, /config\.enforce/],
    [{ escalateAfter: 0 }, /config\.escalateAfter/],
    [{ escalateAfter: 6 }, /config\.escalateAfter/],
    [{ escalateAfter: 1.5 }, /config\.escalateAfter/],
    [{ subagents: 'all' }, /config\.subagents/],
    [{ text: 1 }, /config\.text/],
    [{ extra: false }, /config\.extra/],
    [{ debug: 'on' }, /config\.debug/],
    [{ logFile: 3 }, /config\.logFile/],
  ]
  for (const [config, pattern] of bad) {
    assert.throws(() => resolveConfig(config), pattern, JSON.stringify(config))
  }
})

test('buildSectionText never returns an empty contract', () => {
  for (const style of STYLES) {
    const text = buildSectionText(resolveConfig({ style }))
    assert.ok(text.trim().length > 200, `${style} section is too short`)
    assert.ok(text.endsWith('\n'))
    assert.doesNotMatch(text, /\n\n\n/)
  }
})

// --- v0.6.0: language, style-linked budget, bounded state -----------------

test('maxSentences 0 follows the style budget', () => {
  assert.equal(resolveConfig({}).maxSentences, 3, 'the default follows standard')
  assert.equal(resolveConfig({ style: 'concise', maxSentences: 0 }).maxSentences, 2)
  assert.equal(resolveConfig({ style: 'verbose', maxSentences: 0 }).maxSentences, 5)
  assert.equal(resolveConfig({ style: 'verbose', maxSentences: 2 }).maxSentences, 2, 'an explicit value wins')
  assert.match(buildSectionText(resolveConfig({ style: 'verbose', maxSentences: 0 })), /1–5 句/)
})

test('the compact contract keeps every rule in fewer characters', () => {
  const full = buildSectionText(resolveConfig({ contract: 'full' }))
  const compact = buildSectionText(resolveConfig({ contract: 'compact' }))
  assert.ok(
    compact.length < full.length * 0.6,
    `compact (${compact.length}) should be much shorter than full (${full.length})`,
  )
  assert.match(compact, /## 过程叙述/)
  assert.match(compact, /硬性要求/)
  assert.match(compact, /开场/)
  assert.match(compact, /1–3 句/)
  const compactEn = buildSectionText(resolveConfig({ contract: 'compact', language: 'en' }))
  assert.match(compactEn, /## Interim narration/)
  assert.match(compactEn, /Hard requirement/)
})

test('buildPreview reports both texts and a size estimate', () => {
  const config = resolveConfig({})
  const preview = buildPreview(config)
  assert.equal(preview.text, buildSectionText(config))
  assert.equal(preview.chars, preview.text.length)
  assert.equal(preview.reminder, buildReminderText(config))
  assert.equal(preview.reminderChars, preview.reminder.length)
  assert.ok(preview.approxTokens > 0)
  const compact = buildPreview(resolveConfig({ contract: 'compact' }))
  assert.ok(compact.approxTokens < preview.approxTokens, 'compact should estimate fewer tokens')
})

test('language detection follows the user text', () => {
  assert.equal(detectLanguage('请帮我检查一下这个文件的改动'), 'zh')
  assert.equal(detectLanguage('Please review the changes and summarize them for me'), 'en')
  assert.equal(detectLanguage('ok'), undefined)
  assert.equal(detectLanguage(''), undefined)
  assert.equal(detectLanguage(undefined), undefined)
  assert.equal(analyzeUserMessage({ role: 'user', content: [{ type: 'text', text: ' hello ' }] }), 'hello')
  assert.equal(analyzeUserMessage(' plain '), 'plain')
  assert.equal(analyzeUserMessage({ content: [{ type: 'tool-result', text: 'x' }] }), '')
  assert.equal(resolveLanguage(resolveConfig({ language: 'en' }), 'zh'), 'en')
  assert.equal(resolveLanguage(resolveConfig({ language: 'zh' }), 'en'), 'zh')
  assert.equal(resolveLanguage(resolveConfig({ language: 'auto' }), 'en'), 'en')
  assert.equal(resolveLanguage(resolveConfig({ language: 'auto' }), undefined), 'zh')
})

test('language: auto follows the session user messages', () => {
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, { language: 'auto' })
  const section = sections.find((candidate) => candidate.name === SECTION_NAME)
  const reminder = sections.find((candidate) => candidate.name === REMINDER_SECTION_NAME)
  const emit = listeners.get('session/event')
  const session = { id: 'lang-1' }
  assert.match(section.text({ agent: { session } }), /## 过程叙述/)

  emit(session, {
    type: 'user/message',
    data: {
      message: { role: 'user', content: [{ type: 'text', text: 'Please explain what you are doing in English.' }] },
    },
  })
  assert.match(section.text({ agent: { session } }), /## Interim narration/)
  assert.match(reminder.text({ agent: { session } }), /## Narration reminder/)

  // The language is latched for the rest of the turn: a second user message with
  // another language must not rewrite the system prompt mid-turn (cache safety).
  emit(session, {
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: '继续用中文说明' }] } },
  })
  assert.match(section.text({ agent: { session } }), /## Interim narration/)

  // The next turn may re-latch to Chinese.
  emit(session, { type: 'turn/start', data: { turn: 2 } })
  emit(session, {
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: '继续用中文说明' }] } },
  })
  assert.match(section.text({ agent: { session } }), /## 过程叙述/)
})

test('the tracker remembers the user language across turns', () => {
  const tracker = createNarrationTracker()
  const session = { id: 's-lang' }
  tracker.observe(session, {
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: 'Use English please, thanks a lot.' }] } },
  })
  assert.equal(tracker.language(session), 'en')
  tracker.observe(session, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(tracker.language(session), 'en', 'a new turn keeps the language')
  tracker.observe(session, {
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: '现在请用中文继续说' }] } },
  })
  assert.equal(tracker.language(session), 'zh')
  assert.equal(tracker.language({ id: 'unknown' }), undefined)
})

test('a host runtime-context snapshot does not decide the language', () => {
  // The host appends its session snapshot as an English `user/message` with
  // `source.kind === 'runtime-context'`, wrapped in <system-reminder>. Treating
  // it as the user's own words flipped the whole prompt to English after a short
  // message such as "ok".
  const snapshot = {
    type: 'user/message',
    data: {
      message: {
        role: 'user',
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: '<system-reminder>\nThe following information describes your current session: working directory C:\\tmp\n</system-reminder>' }],
      },
    },
  }
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, { language: 'auto' })
  const section = sections.find((candidate) => candidate.name === SECTION_NAME)
  const session = { id: 'rt-1' }
  const emit = listeners.get('session/event')

  // A short message in no detectable language leaves the fallback in place.
  emit(session, {
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: 'ok' }] } },
  })
  emit(session, snapshot)
  assert.match(section.text({ agent: { session } }), /## 过程叙述/, 'the English snapshot must not flip the language')

  // The same snapshot arriving as a bare string message is filtered by kind.
  const tracker = createNarrationTracker()
  tracker.observe(session, snapshot)
  assert.equal(tracker.language(session), undefined)

  // A real Chinese message still retargets the language.
  emit(session, {
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: '现在请用中文继续说' }] } },
  })
  assert.match(section.text({ agent: { session } }), /## 过程叙述/)
})

test('system-reminder blocks are stripped before language detection', () => {
  assert.equal(stripSystemReminders('<system-reminder>all english words here</system-reminder>'), '')
  assert.equal(
    stripSystemReminders('<system-reminder>x</system-reminder>请继续'),
    '请继续',
    'the block is removed and the rest kept',
  )
  assert.equal(stripSystemReminders(undefined), '')
  assert.equal(stripSystemReminders('<system-reminder>a</system-reminder><SYSTEM-REMINDER>b</SYSTEM-REMINDER>'), '', 'case-insensitive')
  assert.equal(isRuntimeContextMessage({ source: { kind: 'runtime-context' } }), true)
  assert.equal(isRuntimeContextMessage({ source: { kind: 'user' } }), false)
  assert.equal(isRuntimeContextMessage(undefined), false)
  assert.equal(
    analyzeUserMessage({
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>the following information is all in English</system-reminder>继续干活' }],
    }),
    '继续干活',
  )
})

test('failed attempts, interruptions and replay do not count as silent steps', () => {
  const tracker = createNarrationTracker()
  const event = (type, extra) => tracker.observe('retry', { type, data: { turn: 1, step: 1, ...extra } })
  event('turn/start')
  event('assistant/attempt', { stream: [] })
  event('assistant/message', { interrupted: true, message: { content: [{ type: 'text', text: 'partial' }] } })
  assert.equal(tracker.state('retry').attempts, 1)
  assert.equal(tracker.state('retry').interruptions, 1)
  assert.equal(tracker.state('retry').narratedSteps, 0)
  const silent = { message: { content: [{ type: 'tool-call' }] } }
  event('assistant/message', silent)
  event('assistant/message', silent)
  assert.equal(tracker.silentSteps('retry'), 1)
  event('turn/start', { turn: 2 })
  event('assistant/message', silent)
  assert.equal(tracker.silentSteps('retry'), 0)
  assert.equal(tracker.state('retry').attempts, 0)
})

test('pre-step preserves decisions and repairs missed turn starts only on entry', async () => {
  const { ctx, listeners, sections } = fakeCtx()
  apply(ctx, {})
  const agent = { session: { id: 'repair' } }
  const emit = (type, data) => listeners.get('session/event')(agent.session, { type, data })
  emit('turn/start', { turn: 1 })
  emit('user/message', { content: 'Please reply in English' })
  const enter = { kind: 'enter', messages: [] }
  const reject = { kind: 'reject' }
  const check = async decision => assert.equal(await listeners.get('agent/pre-step')({ agent, turn: 2 }, async () => decision), decision)
  await check(reject)
  emit('user/message', { text: '切换中文' })
  assert.match(sections[0].text({ agent }), /Interim narration/)
  await check(enter)
  emit('user/message', { text: '切换中文' })
  await check(enter)
  emit('user/message', { text: 'Please reply in English' })
  assert.match(sections[0].text({ agent }), /过程叙述/)
})

test('cached sections isolate sessions and refresh after a live edit', () => {
  const { ctx, listeners, sections } = fakeCtx()
  let reminderOn = true
  let contract = 'full'
  apply(ctx, { reminder: ref(() => reminderOn), contract: ref(() => contract) })
  const [main, reminder] = sections
  const a = { session: { id: 'one' } }
  const b = { session: { id: 'two' } }
  const send = (context, type, data) => listeners.get('session/event')(context.session, { type, data })
  send(a, 'user/message', { content: 'Please respond in English' })
  send(b, 'user/message', { content: '继续处理' })
  const full = main.text(a)
  assert.match(full, /Interim narration/)
  assert.match(main.text(b), /过程叙述/)
  send(a, 'assistant/message', { step: 1, message: { content: [{ type: 'tool-call' }] } })
  assert.match(reminder.text(a), /a recent turn/)
  assert.doesNotMatch(reminder.text(b), /最近一轮出现过/)
  assert.doesNotMatch(reminder.text({ session: { id: 'three' } }), /最近一轮出现过/)
  assert.equal(main.text(a), full)
  contract = 'compact'
  assert.ok(main.text(a).length < full.length)
  reminderOn = false
  assert.equal(reminder.text(a), '')
  reminderOn = true
  assert.match(reminder.text(a), /a recent turn/)
})

test('all user payload shapes exclude host reminders', () => {
  const text = '<system-reminder>English runtime snapshot</system-reminder>继续'
  for (const payload of [text, { text }, { content: text }]) assert.equal(analyzeUserMessage(payload), '继续')
  const tracker = createNarrationTracker()
  tracker.observe('raw', { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: 'English snapshot' } })
  assert.equal(tracker.language('raw'), undefined)
})

test('notices and relays cannot pick the parent language before a real message', () => {
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, { language: 'auto', subagents: 'skip' })
  const session = { id: 'main' }
  const send = (type, data) => listeners.get('session/event')(session, { type, data })
  send('turn/start', { turn: 1 })
  send('user/message', { content: '先检查文件' })
  send('turn/start', { turn: 2 })
  send('user/message', { content: 'ok' })
  for (const kind of ['agent-message', 'subagent-settled', 'runtime-context']) {
    const message = { source: { kind }, role: 'user', content: 'Background agent has finished.' }
    for (const body of [message, { message }, { source: message.source, message: { content: message.content } }]) {
      send('user/message', body)
      assert.match(sections[0].text({ session }), /过程叙述/)
      assert.match(sections[1].text({ session }), /过程叙述提醒/)
    }
  }
  send('user/message', { source: { kind: 'user' }, content: 'Please review the other two files.' })
  assert.match(sections[0].text({ session }), /Interim narration/)
  assert.match(sections[1].text({ session }), /Narration reminder/)
})

test('skipped children, unrelated events and empty lookups do not displace the parent', async () => {
  const { ctx, sections, listeners } = fakeCtx()
  apply(ctx, { subagents: 'skip' })
  const session = { id: 'keep' }
  const send = listeners.get('session/event')
  send(session, { type: 'turn/start', data: { turn: 1 } })
  send(session, { type: 'user/message', data: { content: 'Please review the files.' } })
  send(session, { type: 'assistant/message', data: { step: 1, message: { content: [{ type: 'tool-call' }] } } })
  const expected = sections[1].text({ session })
  assert.match(expected, /a recent turn/)
  for (let i = 0; i <= MAX_TRACKED_SESSIONS; i++) {
    const child = { id: `child${i}`, header: { origin: 'subagent' } }
    const enter = { kind: 'enter', messages: [] }
    send(child, { type: 'turn/start', data: { turn: 1 } })
    send(child, { type: 'user/message', data: { content: '检查文档' } })
    assert.equal(await listeners.get('agent/pre-step')({ agent: { session: child }, turn: 1 }, async () => enter), enter)
    send({ id: `noise${i}` }, { type: 'tool/result', data: {} })
    sections[0].text({ session: { id: `unseen${i}` } })
    sections[1].text({ session: { id: `unseen${i}` } })
  }
  assert.equal(sections[1].text({ session }), expected)
})

test('tracker state stays bounded across many sessions', () => {
  const tracker = createNarrationTracker()
  for (let index = 0; index <= MAX_TRACKED_SESSIONS + 9; index += 1) {
    tracker.observe({ id: `session-${index}` }, { type: 'turn/start', data: { turn: 1 } })
  }
  assert.equal(tracker.state({ id: 'session-0' }).turn, 0, 'the oldest state was evicted')
  assert.equal(tracker.state({ id: `session-${MAX_TRACKED_SESSIONS + 9}` }).turn, 1)
})

// --- debug logging --------------------------------------------------------

test('debug log records the mount and rotates oversized files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interim-narration-'))
  const logFile = path.join(dir, 'debug.log')
  try {
    // Pre-fill beyond the 64 KiB cap to exercise rotation.
    fs.writeFileSync(logFile, 'x'.repeat(70 * 1024))
    const { ctx } = fakeCtx()
    apply(ctx, { debug: true, logFile, style: 'concise', minToolCalls: 1 })
    const content = fs.readFileSync(logFile, 'utf8')
    assert.ok(content.length < 70 * 1024, 'log should have been rotated before writing')
    assert.match(content, /mounted order=8950 style=concise maxSentences=2 minToolCalls=1/)
    assert.match(content, /reminder=true enforce=true escalateAfter=1 subagents=inherit sectionChars=\d+ reminderChars=\d+/)
    assert.match(content, /--- section text ---/)
    assert.match(content, /--- reminder text ---/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('live settings edits leave a debug line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interim-narration-'))
  const logFile = path.join(dir, 'debug.log')
  try {
    const { ctx, listeners } = fakeCtx()
    apply(ctx, { debug: true, logFile })
    const emit = listeners.get('loader/volatile-update')
    assert.equal(typeof emit, 'function', 'plugin should listen for loader/volatile-update')
    emit(['style', 'maxSentences'])
    const content = fs.readFileSync(logFile, 'utf8')
    assert.match(content, /volatile-update paths=\["style","maxSentences"\]/)
    assert.match(content, /style=standard/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a broken log path never breaks mounting', () => {
  const { ctx, sections } = fakeCtx()
  // A regular file cannot be the parent directory of a log.
  apply(ctx, { debug: true, logFile: path.join(import.meta.filename, 'a.log') })
  assert.equal(sections.length, 2)
})

// Minimal, correctly framed ASAR. The source file deliberately contains the
// old strings too, as it does in DSH 0.3.0-rc.4. Only lib/client.js runs.
const oldClient = FOLD_PATCH_REPLACEMENTS.map(item => item.original).join(' BBB ')
function archive(client = oldClient, { source = oldClient, entry = {} } = {}) {
  const src = Buffer.from(source)
  const js = Buffer.from(client)
  const header = { files: {} }
  let dir = header
  for (const name of ['dsh', 'node_modules', '@deepseek-ai', 'dsh-client-ui-chat']) {
    dir = dir.files[name] = { files: {} }
  }
  dir.files.src = { files: { 'view.tsx': { offset: '0', size: src.length } } }
  dir.files.lib = { files: { 'client.js': { offset: String(src.length), size: js.length, ...entry } } }
  const json = Buffer.from(JSON.stringify(header))
  const headerSize = 8 + Math.ceil(json.length / 4) * 4
  const prefix = Buffer.alloc(8 + headerSize)
  for (const [i, value] of [4, headerSize, headerSize - 4, json.length].entries()) prefix.writeUInt32LE(value, i * 4)
  json.copy(prefix, 16)
  return Buffer.concat([prefix, src, js])
}

async function withArchive(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fold-'))
  const file = path.join(dir, 'app.asar')
  try {
    fs.writeFileSync(file, archive())
    return await fn(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('a compatible legacy archive changes only the compiled entry and reverts exactly', () => withArchive(file => {
  const initial = foldPatchStatus(file)
  assert.equal(initial.state, 'original')
  assert.equal(initial.canApply, true)
  assert.equal(initial.canRevert, false)
  const applied = applyFoldPatch(file)
  assert.equal(applied.state, 'patched')
  assert.equal(applied.canRevert, true)
  assert.ok(applied.meta)
  assert.deepEqual(fs.readFileSync(file), archive(FOLD_PATCH_REPLACEMENTS.map(m => m.patched).join(' BBB ')))
  assert.deepEqual(fs.readFileSync(backupPathFor(file)), archive())
  const reverted = revertFoldPatch(file)
  assert.equal(reverted.state, 'original')
  assert.equal(reverted.meta, null)
  assert.deepEqual(fs.readFileSync(file), archive())
  assert.equal(applyFoldPatch(file).canRevert, true, 'an exact backup can be reused')
}))

test('source-only, duplicate, mixed, protected and malformed matches never authorize writes', () => withArchive(file => {
  const [a, b, c] = FOLD_PATCH_REPLACEMENTS
  for (const bytes of [
    archive('export const minified = true'), Buffer.from(oldClient), archive().subarray(0, -1),
    archive([a.original, a.original, c.original].join(' ')), archive(b.original),
    archive([a.original, b.patched, c.original].join(' ')),
    archive(oldClient, { entry: { integrity: { algorithm: 'SHA256' } } }),
    archive(oldClient, { entry: { offset: '-1' } }), archive(oldClient, { entry: { unpacked: true } }),
    archive([a.patched, b.patched, c.patched].join(' ')),
  ]) {
    fs.writeFileSync(file, bytes)
    const status = foldPatchStatus(file)
    assert.equal(status.canApply, false)
    assert.equal(status.canRevert, false)
    assert.throws(() => applyFoldPatch(file), /兼容检查/)
    assert.throws(() => revertFoldPatch(file), /兼容检查/)
    assert.deepEqual(fs.readFileSync(file), bytes)
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['app.asar'])
  }
}))

test('a stale same-size backup cannot replace an updated installation', () => withArchive(file => {
  applyFoldPatch(file)
  const updated = archive(oldClient, { source: 'Z' + oldClient.slice(1) })
  assert.equal(updated.length, archive().length)
  fs.writeFileSync(file, updated)
  const afterUpdate = foldPatchStatus(file)
  assert.equal(afterUpdate.stale, true)
  assert.equal(afterUpdate.canApply, false)
  assert.throws(() => revertFoldPatch(file), /兼容检查/)
  assert.throws(() => applyFoldPatch(file), /兼容检查/)
  assert.deepEqual(fs.readFileSync(file), updated)
  assert.deepEqual(fs.readFileSync(backupPathFor(file)), archive())
}))

test('a corrupted backup or occupied staging file cannot damage a live file', () => withArchive(file => {
  const staging = `${file}.interleaved.tmp`
  fs.writeFileSync(staging, 'not ours')
  assert.throws(() => applyFoldPatch(file), { code: 'EEXIST' })
  assert.deepEqual(fs.readFileSync(file), archive())
  assert.equal(fs.readFileSync(staging, 'utf8'), 'not ours')
  fs.unlinkSync(staging)
  applyFoldPatch(file)
  const patched = fs.readFileSync(file)
  fs.writeFileSync(backupPathFor(file), Buffer.alloc(patched.length))
  assert.equal(foldPatchStatus(file).canRevert, false)
  assert.throws(() => revertFoldPatch(file), /兼容检查/)
  assert.deepEqual(fs.readFileSync(file), patched)
}))

test('concurrent inspections share one async helper and reject overlapping writes', () => withArchive(async file => {
  const pending = runPatchAction('status', file)
  assert.equal(typeof pending.then, 'function')
  assert.equal(runPatchAction('status', file), pending)
  await assert.rejects(runPatchAction('apply', file), { status: 409 })
  assert.equal((await pending).canApply, true)
  assert.deepEqual(fs.readFileSync(file), archive())
}))

test('the route rejects malformed writes and never patches a source-only match', () => withArchive(async file => {
  const bytes = archive('compiled differently')
  fs.writeFileSync(file, bytes)
  async function call(method, body = '', contentType = 'application/json') {
    const req = Object.assign(Readable.from([body]), { method, headers: { 'content-type': contentType } })
    const res = { writeHead(code) { this.code = code }, end(value) { this.payload = value && JSON.parse(String(value)) } }
    await foldPatchHandler(req, res, () => file)
    return res
  }
  assert.equal((await call('DELETE')).code, 405)
  assert.equal((await call('POST', '{}', 'text/plain')).code, 415)
  assert.equal((await call('POST', 'x'.repeat(65537))).code, 413)
  for (const invalid of ['null', '{', '{}', '{"action":"other"}']) assert.equal((await call('POST', invalid)).code, 400)
  const status = await call('GET')
  assert.equal(status.code, 200)
  assert.equal(status.payload.state, 'unknown')
  assert.equal(status.payload.canApply, false)
  assert.equal((await call('HEAD')).payload, undefined)
  assert.equal((await call('POST', '{"action":"apply"}')).code, 400)
  assert.deepEqual(fs.readFileSync(file), bytes)
}))

test('the fold-patch route is registered when webServer is available', () => {
  const registrations = []
  const { ctx } = fakeCtx()
  ctx.inject = (services, callback) => {
    if (services[0] === 'sessionProjections') return
    assert.deepEqual(services, ['webServer'])
    callback({
      effect: (fn) => fn(),
      webServer: {
        register(spec) {
          registrations.push(spec)
          return () => {}
        },
      },
    })
  }
  apply(ctx, {})
  const fold = registrations.find((entry) => entry.path === FOLD_PATCH_ROUTE)
  const meta = registrations.find((entry) => entry.path === META_ROUTE)
  assert.ok(fold, 'the fold-patch route must be registered')
  assert.ok(meta, 'the version route must be registered')
  assert.equal(fold.kind, 'exact')
  assert.equal(meta.kind, 'exact')
  assert.equal(fold.auth, 'required')
  assert.equal(meta.auth, 'required')
  assert.equal(typeof fold.handler, 'function')
  assert.equal(typeof meta.handler, 'function')
})

test('the compiled version matches package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, pkg.version)
})

test('an invalid live config falls back to the last valid setting', () => {
  const raw = { style: 'verbose', debug: false }
  const { ctx, sections } = fakeCtx()
  apply(ctx, raw)
  const main = sections.find((candidate) => candidate.name === SECTION_NAME)
  const before = main.text()
  assert.match(before, /1–5 句/, 'verbose should render five sentences')
  raw.style = 'fancy'
  const after = main.text()
  assert.equal(after, before, 'a malformed value must not break the prompt')
  raw.style = 'verbose'
  assert.equal(main.text(), before)
  assert.equal(sections.length, 2)
})

test('a failed initial read is inert and recovery keeps disabled and skip policies', () => {
  const { ctx, sections } = fakeCtx()
  let failing = true, active = false
  const raw = { enabled: ref(() => { if (failing) throw new Error('temporary'); return active }), subagents: 'skip' }
  apply(ctx, raw)
  const texts = context => sections.map(section => section.text(context))
  const child = { session: { header: { origin: 'subagent' } } }
  assert.deepEqual(texts(), ['', ''])
  failing = false
  assert.deepEqual(texts(), ['', ''])
  failing = true
  assert.deepEqual(texts(), ['', ''])
  active = true
  failing = false
  assert.ok(texts().every(Boolean))
  raw.subagents = ref(() => { throw new Error('unreadable') })
  assert.deepEqual(texts(child), ['', ''])
  raw.subagents = 'inherit'
  assert.ok(texts(child).every(Boolean))
})

test('manual version checks coalesce, report bad metadata and can retry', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => ({ ok: true, json: async () => ++calls === 1 ? {} : { name: PLUGIN, version: VERSION } })
  try {
    const results = await Promise.all(Array.from({ length: 10 }, () => readLatestVersion(true)))
    assert.equal(calls, 1)
    assert.ok(results.every(value => value.latest === null && value.error))
    assert.equal((await readLatestVersion(true)).latest, VERSION)
    assert.equal((await readLatestVersion()).latest, VERSION)
    assert.equal(calls, 2)
  } finally { globalThis.fetch = realFetch }
})

async function versionRequest(query, method = 'GET', handler = metaHandler) {
  const reply = {}
  await handler({ method, url: `${META_ROUTE}?${query}` }, {
    writeHead(code, headers) { reply.status = code; reply.headers = headers },
    end(bytes) { if (bytes) reply.body = JSON.parse(String(bytes)) },
  })
  return reply
}

test('a manual check detects replaced plugin files without confusing them with a new npm release', async () => {
  // Load a real second copy, then change only its manifest. Neither the
  // already-loaded module nor the checkout should acquire the new version.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'narration version-'))
  const file = path.join(dir, 'package.json')
  const manifest = (version, name = PLUGIN) => JSON.stringify({ type: 'module', name, version })
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return { ok: true, json: async () => ({ name: PLUGIN, version: '8.0.0' }) }
  }
  try {
    fs.cpSync(new URL('../lib/', import.meta.url), path.join(dir, 'lib'), { recursive: true })
    fs.writeFileSync(file, manifest(VERSION))
    const host = await import(pathToFileURL(path.join(dir, 'lib', 'core.js')))
    const legacy = `refresh=1&clientVersion=${encodeURIComponent(VERSION)}`
    const query = `${legacy}&checkFiles=1`
    const call = (params = query, method) => versionRequest(params, method, host.metaHandler)
    assert.equal((await call()).body.latest, '8.0.0')
    assert.equal(calls, 1)
    for (const fileVersion of ['8.0.0', '0.0.1', `${VERSION}+build.2`]) {
      fs.writeFileSync(file, manifest(fileVersion))
      const stale = await call()
      assert.equal(stale.status, 200)
      assert.equal(stale.headers['cache-control'], 'no-store')
      assert.deepEqual(stale.body, { ok: true, version: VERSION, fileVersion, latest: null, error: null, checkedAt: null })
      assert.equal((await call(query, 'HEAD')).body, undefined)
    }
    assert.deepEqual((await call('refresh=1&clientVersion=0.0.1&checkFiles=1')).body,
      { ok: true, version: VERSION, latest: null, error: null, checkedAt: null })
    assert.equal((await call('')).body.latest, '8.0.0', 'file drift must not overwrite npm metadata')
    assert.equal(calls, 1, 'local mismatches do not query npm')
    for (const params of [legacy, 'refresh=1&checkFiles=1', 'refresh=1']) {
      assert.equal((await call(params)).body.latest, '8.0.0', 'old clients still get their expected payload')
    }
    assert.equal(calls, 4)
    for (const content of [manifest(VERSION), manifest('7.0.0', 'other'), manifest('0.01.1'),
      manifest('PRIVATE_FILE_DETAIL'), '{', manifest('7.0.0') + ' '.repeat(65536), null]) {
      if (content === null) fs.unlinkSync(file)
      else fs.writeFileSync(file, content)
      const result = await call()
      assert.equal(result.body.latest, '8.0.0', 'unverified files cannot trigger a restart notice')
      assert.ok(!Object.hasOwn(result.body, 'fileVersion'))
      assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE_FILE_DETAIL|narration version-/)
    }
    assert.equal(calls, 11)
  } finally {
    globalThis.fetch = realFetch
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('a stale interface gets the host version without starting or waiting for a registry lookup', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return { ok: true, json: async () => ({ name: PLUGIN, version: '9.9.9' }) }
  }
  try {
    const query = 'refresh=1&clientVersion=0.0.1'
    const mismatch = await versionRequest(query)
    assert.equal(calls, 0, 'a version mismatch is already known locally')
    assert.equal(mismatch.status, 200)
    assert.equal(mismatch.headers['cache-control'], 'no-store')
    assert.deepEqual(mismatch.body, { ok: true, version: VERSION, latest: null, error: null, checkedAt: null })
    assert.equal((await versionRequest(query, 'HEAD')).body, undefined)
    assert.equal((await versionRequest('refresh=1', 'POST')).status, 405)
    await metaHandler({ method: 'GET', url: `${META_ROUTE}?refresh=1` }, { destroyed: true })
    assert.equal(calls, 0)
    const payload = await versionRequest(`refresh=1&clientVersion=${encodeURIComponent(VERSION)}`)
    assert.equal(payload.status, 200)
    assert.equal(payload.body.version, VERSION)
    assert.equal(payload.body.latest, '9.9.9')
    assert.equal(payload.body.error, null)
    assert.ok(Number.isFinite(Date.parse(payload.body.checkedAt)))
    assert.equal(calls, 1)
    assert.equal((await versionRequest(query)).body.latest, null, 'never attach a cached result to a mismatch')
    assert.equal((await versionRequest('')).body.latest, '9.9.9', 'a mismatch must not overwrite the cached result')
    assert.equal(calls, 1)
    assert.equal((await versionRequest('refresh=1')).body.latest, '9.9.9', 'legacy clients can still refresh')
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a stale interface does not join another page’s pending npm request', async () => {
  const realFetch = globalThis.fetch
  let finish
  globalThis.fetch = () => new Promise(resolve => { finish = resolve })
  const lookup = readLatestVersion(true)
  try {
    const result = await Promise.race([
      versionRequest('refresh=1&clientVersion=0.0.1'),
      new Promise(resolve => setImmediate(() => resolve(null))),
    ])
    assert.equal(result?.body.version, VERSION)
    assert.equal(result.body.latest, null)
  } finally {
    finish({ ok: true, json: async () => ({ name: PLUGIN, version: VERSION }) })
    await lookup
    globalThis.fetch = realFetch
  }
})

test('registry errors are bounded, actionable and never echo request or response details', async () => {
  const realFetch = globalThis.fetch
  const detail = 'PRIVATE_NETWORK_DETAIL'
  try {
    for (const [errorCode, reply] of [
      ['timeout', () => { throw Object.assign(new Error(detail), { name: 'TimeoutError' }) }],
      ['network', () => { throw new Error(detail) }],
      ['limited', () => ({ ok: false, status: 429 })],
      ['service', () => ({ ok: false, status: 503 })],
      ['service', () => ({ ok: false, status: 404 })],
      ['invalid', () => ({ ok: true, json: async () => { throw new SyntaxError(detail) } })],
      ['invalid', () => ({ ok: true, json: async () => ({ name: detail, version: '9.9.9' }) })],
      ['invalid', () => ({ ok: true, json: async () => ({ name: PLUGIN, version: detail.repeat(100) }) })],
    ]) {
      globalThis.fetch = async () => reply()
      const { body } = await versionRequest(`refresh=1&clientVersion=${VERSION}`)
      assert.equal(body.version, VERSION)
      assert.equal(body.latest, null)
      assert.equal(body.errorCode, errorCode)
      assert.ok(body.error, 'older clients still receive a readable failure')
      assert.doesNotMatch(JSON.stringify(body), /PRIVATE_NETWORK_DETAIL/)
    }
  } finally { globalThis.fetch = realFetch }
})

// The live benchmark is opt-in. Its scoring rules must also hold offline.
test('benchmark scores the exact answer and never infers missing token usage', () => {
  assert.ok(answerMatches(' ３９\n', '39'))
  for (const answer of ['不是 39 箱，实际 30 箱', '139', '39箱', undefined]) {
    assert.equal(answerMatches(answer, '39'), false)
  }
  const usage = { inputTokens: 3, outputTokens: 2, cacheReadTokens: 7, totalTokens: 12 }
  assert.deepEqual(totals([usage, usage]), { total: 24, input: 6, output: 4, cacheRead: 14 })
  assert.equal(totals([usage, undefined]).total, null)
  assert.equal(totals([usage, { inputTokens: 1, outputTokens: 3 }]).cacheRead, null)
  assert.equal(totals([]).total, null)
})

test('the benchmark checks only effective named instructions, not notices, quotes or unrelated blocks', () => {
  const on = { main: SECTION_NAME, tail: REMINDER_SECTION_NAME, contract: 'main', reminders: ['base', 'extra', 'follow'] }
  const off = { ...on, contract: '', reminders: [''] }
  const section = (name, contentIndex) => ({ name, state: 'active', contentIndex })
  const text = text => ({ type: 'text', text })
  const system = (sections, content, flags = {}) => ({ role: 'system', content, source: { kind: 'system-prompt', sections, ...flags } })
  const unreadable = { type: 'text', get text() { throw new Error('unrelated text') } }
  const base = system([section('other', 0), section(on.main, 1), section(on.tail, 2)], [unreadable, text('main'), text('base')])
  const change = system([{ ...section(on.tail, 1), noticeIndex: [0] }], [unreadable, text('extra')])
  const other = ['user', 'assistant', 'tool'].map(role => ({ role, get content() { throw new Error('not a system message') } }))
  assert.equal(promptLevel([base, ...other], on), 0)
  assert.equal(promptLevel([base, ...other, change], on), 1)
  assert.equal(promptLevel([base, change, system([section(on.tail, 0)], [text('follow')])], on), 2)
  assert.equal(promptLevel([system([], []), ...other], off), 0)
  assert.equal(promptLevel([base], off), null)
  assert.equal(promptLevel([base], { ...on, contract: 'wrong variant' }), null)
  assert.equal(promptLevel([base, system([], [], { reset: true })], on), null)
  assert.equal(promptLevel([base, system([{ name: on.tail, state: 'retired' }], [])], on), null)
  assert.equal(promptLevel([base, system([section(on.tail, 1)], [text('extra')])], on), null)
  assert.equal(promptLevel([{ role: 'user', content: [text('main'), text('base')] }], off), null)
  assert.equal(promptLevel([system([], [], { complete: true })], off), null, 'a complete preset is not a valid control')
  assert.equal(promptLevel([base, system([], [], { reset: true })], off), null, 'an earlier treatment contaminates the control')
})

test('the benchmark counts only root dispatches and scores one successful commit after a retry', () => {
  const expected = { main: 'main', tail: 'tail', contract: '', reminders: [''] }
  const root = { id: 'root', header: {} }, child = { id: 'child', header: { origin: 'subagent' } }
  const messages = [{ role: 'system', source: { kind: 'system-prompt', sections: [] }, content: [] }]
  const tool = { type: 'tool-call', get arguments() { throw new Error('tool input') } }
  const reply = { message: { content: [{ type: 'text', text: 'Checking record.' }, tool] } }
  function trial(exercise, policy = expected) {
    const { ctx, listeners } = fakeCtx()
    const reports = []
    observeTrial(ctx, { expected: policy, isLoopRequest: data => data.loop, observer: observeRun(), finish: v => reports.push(v) })
    const emit = (type, data = {}, target = root) => listeners.get('session/event')(target, { type, data })
    const dispatch = extra => {
      let calls = 0
      const sentinel = {}
      const options = Object.freeze({ sessionId: 'root', provider: 'local', model: 'mock-model',
        tools: [{ name: 'lookup_record', description: 'test', parameters: {} }], messages, loop: true, ...extra })
      assert.equal(listeners.get('llm/stream')(options, () => { calls++; return sentinel }), sentinel)
      assert.equal(calls, 1, 'observation must never block or duplicate a model call')
    }
    emit('turn/start', {}, child)
    emit('turn/start')
    dispatch({ loop: false }) // title generation
    dispatch({ sessionId: 'child' })
    emit('assistant/message', reply, child)
    emit('turn/end', {}, child)
    exercise(dispatch, emit)
    emit('turn/end', { reason: { kind: 'completed' } })
    emit('turn/end')
    assert.equal(reports.length, 1)
    return reports[0]
  }
  const result = trial((dispatch, emit) => {
    dispatch(); emit('assistant/attempt', { get stream() { throw new Error('failed output') } })
    dispatch(); emit('assistant/message', reply)
    dispatch(); emit('assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } })
  })
  assert.equal(result.calls, 1)
  assert.equal(result.notes, 1)
  assert.equal(result.requests, 3)
  assert.equal(result.retries, 1)
  assert.equal(result.commits, 2)
  assert.doesNotMatch(JSON.stringify(result), /Checking record|done|root|lookup_record/)
  assert.equal(trial((_, emit) => emit('assistant/message', reply)), null)
  assert.equal(trial(dispatch => dispatch()), null)
  for (const extra of [{ tools: [] }, { messages: [] }, { messages: [null] }, { tools: [null] }]) {
    assert.equal(trial((dispatch, emit) => { dispatch(extra); emit('assistant/message', reply) }), null)
  }
  assert.equal(trial((dispatch, emit) => { dispatch(); emit('assistant/message', { ...reply, interrupted: true }) }), null)
  const report = summarise([{ ...result, id: 'sequence', requiredCalls: 1 },
    { ...result, id: 'parallel', requiredCalls: 2, calls: 2 }])
  assert.deepEqual(report.batchMismatches, ['parallel'])
  assert.deepEqual(report.callMismatches, [])
  assert.equal(report.retries, 2)
  assert.equal(report.requests, 6)
  assert.equal(summarise([observeRun().snapshot()]).requests, null)
  for (const change of [{ model: 'other' }, { provider: 'other' }, { reasoningEffort: 'high' },
    { tools: [{ name: 'lookup_record', description: 'different', parameters: {} }] },
    { toolHistory: { tools: [{ name: 'other' }], updates: [] } }]) {
    assert.equal(trial((dispatch, emit) => {
      dispatch(); emit('assistant/message', reply)
      dispatch(change); emit('assistant/message', reply)
    }), null)
  }

  const on = { ...expected, contract: 'full', reminders: ['base', 'once', 'twice'] }
  const request = level => ({ messages: [{
    role: 'system', source: { kind: 'system-prompt', sections: [
      { name: 'main', contentIndex: 0, state: 'active' }, { name: 'tail', contentIndex: 1, state: 'active' },
    ] }, content: [{ type: 'text', text: on.contract }, { type: 'text', text: on.reminders[level] }],
  }] })
  const quiet = { message: { content: [tool] } }
  const answer = { message: { content: [{ type: 'text', text: 'finished' }] } }
  function runLevels(levels) {
    return trial((dispatch, emit) => {
      for (const [level, message] of levels) {
        dispatch(request(level))
        if (message) emit('assistant/message', message)
        else emit('assistant/attempt')
      }
    }, on)
  }
  assert.equal(runLevels([[0, quiet], [0, answer]]), null, 'missed opening must be followed by a reminder')
  assert.equal(runLevels([[0, reply], [2, answer]]), null, 'an opening must not trigger a follow-up')
  assert.equal(runLevels([[0, quiet], [1], [0, reply]]), null, 'a retry cannot downgrade the instruction')
  const retry = runLevels([[0, quiet], [1], [1, reply], [1, answer]])
  assert.equal(retry.escalatedRequests, 3)
  assert.equal(retry.escalatedCommits, 2)
  assert.deepEqual(summarise([retry]).afterReminder, [1, 1], 'neither the failure nor the final answer is a tool batch')
  const streak = [[0, quiet], [1, quiet], [1, quiet], [1, quiet]]
  assert.equal(runLevels([...streak, [1, answer]]), null)
  assert.equal(runLevels([...streak, [2, answer]]).commits, 5)
  assert.equal(runLevels([[0, reply], [0, quiet], [0, quiet], [1, answer]]).commits, 4)
  const late = { message: { content: [tool, { type: 'text', text: 'Found the amount.' }] } }
  assert.equal(runLevels([[0, quiet], [1, quiet], [1, late], [1, quiet], [1, answer]]).commits, 5)
})

test('the delivery probe distinguishes lost, late and close-only public text without recording content', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'narration-trace-'))
  try {
    const { ctx, listeners } = fakeCtx()
    const reportFile = path.join(tmp, 'trace')
    attachStreamProbe(ctx, { reportFile })
    const session = { header: {} }
    const event = listeners.get('session/event')
    const stream = listeners.get('agent/assistant-stream')
    event(session, { type: 'turn/start' })
    const hidden = { type: 'reasoning', get text() { throw new Error('private') } }
    const text = { type: 'text', text: 'public marker' }
    const tool = { type: 'tool-call', get arguments() { throw new Error('tool input') } }
    const delta = { type: 'text-delta', index: 1, text: text.text }
    const call = { type: 'block-start', index: 2, blockType: 'tool-call' }
    const closed = block => ({ type: 'block-end', index: 1, block })
    let step = 0
    function simulate(chunks, content) {
      const seq = ++step * 3
      const send = frame => stream({ agent: { session }, frame: { attemptId: `attempt-${step}`, ...frame } })
      send({ type: 'start', turn: 1, step })
      chunks = [...chunks, { type: 'finish', reason: { kind: 'tool-calls' } }]
      for (const [index, chunk] of chunks.entries()) send({ type: 'chunk', index, chunk })
      event(session, { type: 'assistant/message', seq, data: { turn: 1, step, message: { content } } })
      send({ type: 'end', index: chunks.length, outcome: { kind: 'committed', eventType: 'assistant/message', seq } })
    }
    simulate([{ type: 'reasoning-delta', index: 1, get text() { throw new Error('private') } }, closed(hidden), call], [hidden, tool])
    simulate([delta, delta, closed(text), call], [text, tool])
    simulate([delta, closed({ type: 'text', text: '' }), call], [tool])
    simulate([{ ...delta, text: ' ' }, call, delta], [tool, text])
    simulate([closed(text), call], [text, tool])
    assert.equal(fs.readFileSync(reportFile, 'utf8'), 'C/C\nTC/TC\nTC/C\nCT/CT\nEC/TC\n')
    event(session, { type: 'turn/end' })
    event(session, { type: 'turn/start' })
    const send = frame => stream({ agent: { session }, frame: { attemptId: 'wake', ...frame } })
    send({ type: 'start', turn: 2, step: 1 })
    send({ type: 'chunk', index: 0, chunk: delta })
    send({ type: 'chunk', index: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    event(session, { type: 'assistant/message', seq: 20, data: { turn: 2, step: 1, message: { content: [text] } } })
    event({ header: { origin: 'subagent' } }, { type: 'turn/end' })
    assert.ok(fs.readFileSync(reportFile, 'utf8').endsWith('EC/TC\n'))
    event(session, { type: 'turn/end' }) // No end frame for the second answer.
    assert.ok(fs.readFileSync(reportFile, 'utf8').endsWith('EC/TC\nunsettled stream\n'))
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})

test('incomplete or inconsistent streams are not evidence of silence, even on retries', () => {
  const tool = { type: 'tool-call', get arguments() { throw new Error('private input') } }
  const publicText = { type: 'text', text: 'Working on record 8.' }
  const delta = { type: 'text-delta', index: 0, text: publicText.text }
  const call = { type: 'tool-call-delta', index: 1, get argumentsDelta() { throw new Error('private input') } }
  const close = (index, block) => ({ type: 'block-end', index, block })
  const finish = { type: 'finish', reason: { kind: 'tool-calls' } }
  function replay(chunks, { indexes, end = chunks.length, retry = false, content = [publicText, tool], seq = 7 } = {}) {
    const { ctx, listeners } = fakeCtx()
    const session = { header: {} }, trace = []
    const settled = observeStreams(ctx, marker => trace.push(marker))
    const emit = listeners.get('session/event')
    const send = (frame, attemptId = 'a') => listeners.get('agent/assistant-stream')({ agent: { session }, frame: { attemptId, ...frame } })
    emit(session, { type: 'turn/start' })
    send({ type: 'start', turn: 1, step: 1 })
    assert.equal(settled(), false)
    chunks.forEach((chunk, i) => send({ type: 'chunk', index: indexes ? indexes[i] : i, chunk }))
    const type = retry ? 'assistant/attempt' : 'assistant/message'
    emit(session, { type, seq: 7, data: { turn: 1, step: 1, message: { content }, get stream() { throw new Error('private') } } })
    send({ type: 'end', index: end, outcome: { kind: 'committed', eventType: type, seq } })
    if (retry) {
      // A failed attempt alone is never a valid sample. Retry the same step
      // silently so any leaked prose from the failed attempt changes the score.
      send({ type: 'start', turn: 1, step: 1 }, 'b')
      send({ type: 'chunk', index: 0, chunk: call }, 'b')
      send({ type: 'chunk', index: 1, chunk: finish }, 'b')
      emit(session, { type: 'assistant/message', seq: 8, data: { turn: 1, step: 1, message: { content: [tool] } } })
      send({ type: 'end', index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 8 } }, 'b')
    }
    assert.doesNotMatch(JSON.stringify(trace), /Working|private/)
    const counts = { requests: 1 + Number(retry), commits: 1, retries: Number(retry), batches: 1, calls: 1 }
    return settled() ? deliveryCounts(trace, counts) : null
  }
  assert.equal(replay([delta, call, call, close(1, tool), finish]).liveBefore, 1)
  assert.equal(replay([close(0, publicText), close(1, tool), finish]).closeOnlyBefore, 1)
  assert.equal(replay([call, finish], { indexes: [1, 2], end: 3 }), null, 'missing first delta')
  assert.equal(replay([delta, call, finish], { indexes: [0, 0, 1], end: 2 }), null, 'duplicate frame')
  assert.equal(replay([delta, call, finish], { end: 4 }), null, 'missing last frame')
  assert.equal(replay([delta, call, finish], { seq: 8 }), null, 'wrong durable event')
  assert.deepEqual(replay([delta, call], { retry: true }),
    { liveBefore: 0, savedBefore: 0, lostBefore: 0, gainedBefore: 0, closeOnlyBefore: 0 })
  assert.equal(replay([delta, call], { retry: true, end: 3 }), null, 'retry missing a frame')
  assert.equal(replay([delta, call]), null, 'no terminal finish for a successful reply')
  assert.equal(replay([finish, delta, call]), null, 'no text or calls after finish')
  assert.equal(replay([delta, call, finish, finish]), null, 'only one finish per attempt')
  assert.equal(replay([delta, call, finish, { type: 'usage' }]), null, 'usage cannot follow finish')
  assert.equal(replay([close(0, { type: 'text', text: '' }), delta, call, finish], { content: [tool] }), null, 'delta after close')
  assert.equal(replay([{ type: 'block-start', index: 0, blockType: 'reasoning' }, delta, call, finish]), null, 'block type changed')
})

test('transport counters measure tool boundaries, not note quality, retries or final answers', () => {
  const trace = ['retry', 'C/C', 'TC/TC', 'CT/CT', 'TC/C', 'CT/TC', 'ECC/TCC', 'ETC/TTC', 'T/T']
  const counts = { requests: 9, retries: 1, commits: 8, batches: 7, calls: 8 }
  const totals = deliveryCounts(trace, counts)
  assert.deepEqual(totals, { liveBefore: 4, savedBefore: 4, lostBefore: 1, gainedBefore: 1, closeOnlyBefore: 1 })
  const report = summarise([{ ...observeRun().snapshot(), ...counts, ...totals }])
  assert.deepEqual(report.liveTextBeforeTools, [4, 7])
  assert.deepEqual(report.savedTextBeforeTools, [4, 7])
  assert.deepEqual(report.beforeTools, [0, 7])
  assert.equal(deliveryCounts(trace.slice(1), counts), null)
  assert.equal(deliveryCounts(trace, { ...counts, calls: 7 }), null)
  for (const invalid of ['CC/C', 'C/EC', 'unexpected commit', 'C/C\n', null]) {
    assert.equal(deliveryCounts(trace.with(1, invalid), counts), null)
  }
  assert.equal(summarise([observeRun().snapshot()]).lostBefore, null)
})

test('public note metrics separate missing prose, filler, late notes and timely updates without inspecting reasoning', () => {
  const probe = observeRun()
  const text = text => ({ type: 'text', text })
  const hidden = { type: 'reasoning', get text() { throw new Error('must not read private text') } }
  const tool = { type: 'tool-call', get arguments() { throw new Error('must not read tool inputs') } }
  probe.commit([hidden, tool, tool])
  probe.commit([tool, text('已找到两处。')])
  probe.commit([text('我还在处理中，请您稍候。'), hidden, tool])
  probe.commit([hidden, text('已定位差异，下一步复核。'), tool, text('另一条说明。')])
  probe.commit([text('最终回答')])
  const result = probe.snapshot()
  assert.equal(result.opening, false)
  assert.equal(result.batches, 4)
  assert.equal(result.noPublicText, 1)
  assert.equal(result.fillerOnly, 1)
  assert.equal(result.lateOnly, 1)
  assert.equal(result.notes, 1)
  assert.equal(result.silent, result.noPublicText + result.fillerOnly + result.lateOnly)
  assert.doesNotMatch(JSON.stringify(result), /已找到|已定位|最终回答/)
  const report = summarise([{ ...result, requiredCalls: 5 }])
  assert.deepEqual(report.beforeTools, [1, 4])
  assert.deepEqual(report.betweenBatches, [1, 3])
  assert.equal(report.noPublicText, 1)
  assert.equal(report.fillerOnly, 1)
  assert.equal(report.lateOnly, 1)
})

test('independent observer excludes filler and final answers and uses fixed task denominators', () => {
  const tool = { type: 'tool-call' }
  const text = text => ({ type: 'text', text })
  for (const [words, expected] of [['好的！我继续。', false], ['OK，', false], ['……', false], ['好的，已核对金额', true]]) {
    const probe = observeRun()
    const t = createNarrationTracker()
    const content = [text(words), tool]
    probe.commit(content)
    t.observe('a', { type: 'assistant/message', data: { message: { content } } })
    assert.equal(probe.snapshot().opening, expected)
    assert.equal(t.state('a').opened, expected)
  }
  const p = observeRun()
  p.commit([{ type: 'reasoning' }, tool, text('late')])
  p.commit([text('好的'), tool])
  p.commit([text('核对金额。'), tool, tool])
  p.commit([text('核对金额!'), tool])
  p.commit([text('核对金额。')])
  const recorded = p.snapshot()
  assert.equal(recorded.opening, false)
  assert.equal(recorded.calls, 5)
  assert.equal(recorded.batches, 4)
  assert.equal(recorded.longest, 2)
  const report = summarise([
    { ...recorded, id: 'multi', requiredCalls: 5, total: 12 },
    { ...observeRun().snapshot(), id: 'skipped', requiredCalls: 3, total: null },
    { ...observeRun().snapshot(), id: 'direct', requiredCalls: 0, total: 2 },
  ])
  assert.deepEqual(report.openings, [0, 2])
  assert.deepEqual(report.repeats, [1, 2])
  assert.deepEqual(report.consecutiveSilence, [1, 2])
  assert.deepEqual(report.insufficientBatches, ['skipped'])
  assert.deepEqual(report.callMismatches, ['skipped'])
  assert.equal(report.totalTokens, null)
})

// --- session projection (independent from prompt policy) -------------------

const call = (id, name = 'read') => ({ type: 'tool-call', id, name, arguments: 'private arguments' })
const progressEvent = (type, data, seq = 0) => ({ type, seq, time: 1000 + seq, data: { turn: 1, step: 1, ...data } })
const batchEvent = (content, data = {}, seq) => progressEvent('assistant/message', { message: { content }, ...data }, seq)
const resultEvent = (id, data = {}) => progressEvent('tool/result', { message: { toolCallId: id }, ...data })
const startProgress = () => progress.apply(progress.init({}), progressEvent('turn/start'))
const viewOf = state => progress.wire.viewSchema.parse(progress.wire.view(progress.stateSchema.parse(state)))

test('the prompt’s standalone filler examples do not hide progress or defeat the missed-opening reminder', () => {
  for (const [words, substantive] of [
    ...waits.map(words => [words, false]), ...updates.map(words => [words, true]),
    ['继续。', false], ['收到，继续。', false], ['好的 👍', false], ['正在处理……', false], ['我继续处理。', false],
    ['Next.', false], ['OK, working on it.', false], ['👍 Okay, continuing.', false], ['好的，继续核对金额。', true],
    ['正在处理第 3 批。', true], ['Next: verify the build.', true], ['OK, working on item 2.', true],
    ['现在处理下一部分。', false], ['Okay, continuing.', false], ['Ｎｏｗ the next part!', false],
    ['我继续。\n正在处理。', false], ['正在处理，请稍候。', false], ['继续。正在处理。', false],
    ['正在处理，请稍等一下。', false], ['请稍等一下，剩 2 条。', true],
    ['我正在处理。', false], ['我正在处理，请稍候。', false], ['我正在处理第 3 批。', true],
    ['I am working on it.', false], ["I'm working on it. Please wait.", false], ['I’m working on it.', false],
    ['I’m working on item 2.', true], ['I am working on it. Two records are missing.', true],
    ['I.', true], ['I’m checking the totals.', true], ['我正在处理，已有 2 笔退款。', true],
    ['OK! Working on it. Please wait.', false], ['Sure, continuing… Next.', false],
    ['正在处理，请稍候。差 2 元。', true], ['我继续。\n正在处理第 3 批。', true],
    ['OK! Working on it. Invoice 3 is missing.', true], ['请稍候，已收 1 份。', true],
    ['好的，现在处理下一部分。', false], ['收到。\n我继续。', false], ['OK, now the next part.', false],
    ['好的，现在处理下一部分：核对差额。', true], ['OK, now the next part: stock.', true],
    ['现在处理下一部分：核对差额。', true], ['Okay, continuing with invoice 2.', true], ['Now the next part: stock.', true],
  ]) {
    const text = { type: 'text', text: words }
    const event = batchEvent([text, call('a')])
    const tracker = createNarrationTracker()
    tracker.observe('a', event, resolveConfig({}))
    assert.equal(tracker.state('a').opened, substantive, words)
    assert.equal(tracker.escalationSteps('a'), substantive ? 0 : 1, words)
    const probe = observeRun()
    probe.commit(event.data.message.content)
    assert.equal(probe.snapshot().opening, substantive, words)
    const split = [words.slice(0, 3), words.slice(3)].map(text => ({ type: 'text', text }))
    for (const e of [event, batchEvent([...split, call('a')]), batchEvent([call('a'), text])]) {
      assert.equal(viewOf(progress.apply(startProgress(), e)).narrated, substantive, words)
    }
  }
})

test('each tool closes a visible text segment; only the first can be the opening', () => {
  const text = text => ({ type: 'text', text })
  const hidden = { type: 'reasoning', get text() { throw new Error('not a visible note') } }
  for (const [middle, tail, expected] of [
    ['No', '', true], ['正在', '处理', true], ['稍等', '已查到 2 笔。', true],
    ['稍等一下。', '请稍候。', false], ['One moment, please.', 'Still working on it.', false],
    ['请稍', '等一下。', true], ['**One moment**, please.', '正在\n处理。', false],
    ['`OK`', '请稍等。', true], ['One moment,\nplease.', '已查到 3 条。', true],
  ]) {
    const event = batchEvent([text('好的。'), call('a'), text(middle.slice(0, 1)), hidden, text(middle.slice(1)), call('b'), text(tail)])
    assert.deepEqual(inspectStep(event.data.message), { hasText: true, toolCalls: 2, hasNote: false, narrated: expected }, middle)
    assert.equal(viewOf(progress.apply(startProgress(), event)).narrated, expected, middle)
  }
  assert.ok(progress.stateVersion > 9, 'replay old checkpoints with the new classification')
})

test('waiting phrases keep the shared reveal time and cannot interrupt a reminder streak', () => {
  const p = narrationProbe()
  let state = startProgress()
  for (const [i, text] of ['好的，稍等一下。', '**One moment**, please.', '正在\n处理中。', 'I’m still working on it.'].entries()) {
    const step = i + 1, id = `call-${step}`
    p.step(step, 1, text)
    assert.match(p.reminder(), step < 4 ? /最近一轮出现过/ : /进度检查：/)
    state = progress.apply(state, batchEvent([{ type: 'text', text }, call(id)], { step }, step * 2))
    assert.equal(viewOf(state).graceStartedAt, 1002)
    assert.equal(Boolean(viewOf(state).previous), i > 0)
    state = progress.apply(state, resultEvent(id, { step }))
  }
  state = progress.apply(state, batchEvent([{ type: 'text', text: '稍等。' }], { step: 5 }, 10))
  assert.equal(viewOf(state), null, 'a committed answer always clears progress')
})

test('cancellation settles only its own call and cannot reveal the strip as a failure', () => {
  const first = progress.apply(startProgress(), batchEvent([call('a'), call('b'), call('c')]))
  const abort = (id, code) => resultEvent(id, { error: { name: 'AbortError', code, reason: 'private' },
    message: { toolCallId: id, isError: true } })
  const stopped = progress.apply(first, abort('a', 'ABORTED'))
  assert.equal(viewOf(stopped).failed, 0, 'stopping a tool is not a failure')
  assert.equal(viewOf(stopped).cancelled, 1)
  assert.equal(viewOf(stopped).done, 1)
  assert.equal(viewOf(stopped).graceStartedAt, 1000)
  assert.equal(progress.apply(stopped, abort('a', 'ABORTED')), stopped)
  const restored = progress.stateSchema.parse(JSON.parse(JSON.stringify(stopped)))
  const skipped = progress.apply(restored, abort('b', 'ABORTED_BEFORE_DISPATCH'))
  assert.deepEqual(skipped.pending, [{ id: 'c', kind: 'read' }])
  assert.deepEqual(viewOf(skipped).pendingCounts, [1])
  assert.equal(viewOf(skipped).cancelled, 2)
  assert.equal(viewOf(skipped).graceStartedAt, 1000)
  assert.doesNotMatch(JSON.stringify(skipped), /private|AbortError|ABORTED/)
  const finished = progress.apply(skipped, resultEvent('c', { error: { name: 'TimeoutError', code: 'TIMEOUT' } }))
  assert.deepEqual(viewOf(finished), { ...viewOf(skipped), pendingCounts: [0], done: 3, failed: 1, graceStartedAt: null })
  assert.throws(() => progress.wire.viewSchema.parse({ ...viewOf(finished), cancelled: 3 }))
  assert.equal(viewOf(progress.apply(finished, batchEvent([call('d')], { step: 2 }))).cancelled, 0)
  assert.equal(viewOf(progress.apply(skipped, progressEvent('turn/end'))), null)
  for (const error of [{ name: 'AbortError', code: 'TIMEOUT' }, { name: 'OtherError', code: 'ABORTED' }]) {
    assert.equal(viewOf(progress.apply(first, resultEvent('a', { error }))).failed, 1, 'unknown errors stay visible')
  }
})

test('progress registers on the optional projection service without altering prompt output', async () => {
  const { ctx } = fakeCtx()
  let registration, installed
  ctx.inject = ([key], fn) => {
    if (key === 'sessionProjections') registration = fn({ sessionProjections: { async register(def) { installed = def } } })
  }
  apply(ctx, {})
  await registration
  assert.equal(installed, progress)
  assert.equal(installed.wire.summary, false)
  assert.equal(viewOf(progress.init({})), null)
  assert.deepEqual(buildPreview(resolveConfig({ liveProgress: false })), buildPreview(resolveConfig({})))
})

test('long waits use existing narrated projections without changing prompt text or reminders', () => {
  const config = resolveConfig({ longWaitProgress: true })
  assert.equal(config.longWaitProgress, true)
  for (const silentSteps of [0, 1, 4]) {
    assert.deepEqual(buildPreview(config, { silentSteps }), buildPreview(resolveConfig({}), { silentSteps }))
  }
  const start = progress.apply(startProgress(), batchEvent([
    { type: 'text', text: '正在核对两份资料。' }, call('a'), call('b', 'pwsh'),
  ], {}, 100))
  const partial = progress.apply(start, resultEvent('a', { error: { code: 'TIMEOUT' } }))
  const done = progress.apply(partial, resultEvent('b'))
  for (const state of [start, partial, done]) {
    const view = viewOf(state)
    assert.equal(view.narrated, true)
    assert.equal(view.startedAt, 1100)
    assert.equal(view.graceStartedAt, null, 'no silent stretch to inherit')
  }
  assert.deepEqual(viewOf(partial).pendingCounts, [0, 1])
  assert.equal(viewOf(progress.apply(done, batchEvent([call('next')], { step: 2 }, 40100))).graceStartedAt, 41100)
})

test('parallel results are matched once by call id and step, not by completion order', () => {
  const begin = batchEvent([call('a'), call('b'), call('c', 'grep')])
  const first = progress.apply(startProgress(), begin)
  const initial = viewOf(first)
  assert.deepEqual(initial, { turn: 1, step: 1, categories: ['read', 'find'], pendingCounts: [2, 1], total: 3, done: 0, failed: 0, cancelled: 0,
    narrated: false, turnTotal: 3, startedAt: 1000, graceStartedAt: 1000, previous: null })
  assert.equal(progress.apply(first, begin), first)
  const second = progress.apply(first, resultEvent('b', { error: { code: 'FAILED' } }))
  assert.equal(viewOf(first), initial)
  assert.equal(initial.done, 0, 'the previous snapshot must stay unchanged')
  assert.deepEqual(viewOf(second), { ...initial, pendingCounts: [1, 1], done: 1, failed: 1, graceStartedAt: null })
  for (const ignored of [resultEvent('b'), resultEvent('foreign'), resultEvent('a', { turn: 2 }),
    resultEvent('a', { step: 2 }), progressEvent('tool/call', { callId: 'a' }), progressEvent('user/message')]) {
    assert.equal(progress.apply(second, ignored), second, 'unrelated events keep object identity')
  }
  const third = progress.apply(second, resultEvent('c', { message: { source: { callId: 'c' }, isError: true } }))
  assert.deepEqual(viewOf(third).pendingCounts, [1, 0])
  const last = progress.apply(third, resultEvent('a'))
  assert.deepEqual(viewOf(last), { ...initial, pendingCounts: [0, 0], done: 3, failed: 2, graceStartedAt: null })
  assert.equal(progress.apply(last, progressEvent('step/end')), last, 'keep results during the next model wait')
  const next = progress.apply(last, batchEvent([call('a', 'pwsh')], { step: 2 }))
  assert.equal(viewOf(next).turnTotal, 4)
  assert.equal(viewOf(next).done, 0)
  assert.equal(progress.apply(next, resultEvent('a')), next, 'a delayed result cannot settle the next batch')
})

test('all 720 result orders preserve mixed-batch counts across checkpoints and duplicate reports', () => {
  const calls = [
    { id: 'a', name: 'secret-tool', kind: 'other' },
    { id: 'b', name: 'read_image', kind: 'read' },
    { id: 'c', name: 'grep', kind: 'find', error: { name: 'AbortError', code: 'ABORTED' } },
    { id: 'd', name: 'read', kind: 'read', error: { code: 'TIMEOUT' } },
    { id: 'e', name: 'pwsh', kind: 'command' },
    { id: 'f', name: 'unlisted-tool', kind: 'other' },
  ]
  const kinds = ['read', 'find', 'command', 'other']
  const first = progress.apply(startProgress(), batchEvent(calls.map(({ id, name }) => call(`private-${id}`, name))))
  let prefixes = 0, orders = 0

  // Share common prefixes. Derive the oracle from the fixture, not the projection's pending list.
  function visit(state, remaining, order) {
    prefixes++
    const view = viewOf(state)
    assert.deepEqual(view.categories, kinds, order)
    assert.deepEqual(view.pendingCounts, kinds.map(k => remaining.filter(c => c.kind === k).length), order)
    assert.equal(view.done, order.length, order)
    assert.equal(view.cancelled, Number(order.includes('c')), order)
    assert.equal(view.failed, Number(order.includes('d')), order)
    assert.equal(view.graceStartedAt, order.includes('d') ? null : 1000, order)
    assert.doesNotMatch(JSON.stringify(view), /private|secret|unlisted|read_image|grep|pwsh/)
    const checkpoint = JSON.stringify(state)
    const restored = progress.stateSchema.parse(JSON.parse(checkpoint))
    assert.equal(viewOf(progress.apply(restored, progressEvent('turn/end'))), null, order)
    if (!remaining.length) {
      orders++
      const next = viewOf(progress.apply(restored, batchEvent([call('next')], { step: 2 })))
      assert.deepEqual(next.pendingCounts, [1], order)
      assert.deepEqual(next.previous, { categories: kinds, total: 6, failed: 1, cancelled: 1 }, order)
    }
    for (const item of remaining) {
      const event = resultEvent(`private-${item.id}`, item.error ? { error: item.error } : {})
      const next = progress.apply(state, event)
      const path = order + item.id
      assert.deepEqual(progress.apply(restored, event), next, path)
      assert.equal(progress.apply(next, event), next, path)
      visit(next, remaining.filter(c => c !== item), path)
    }
    assert.equal(JSON.stringify(state), checkpoint, `mutated parent at ${order}`)
  }
  visit(first, calls, '')
  assert.equal(orders, 720)
  assert.equal(prefixes, 1957)
})

test('checkpoint and wire reject inconsistent, impossible and non-numeric pending counts', () => {
  const first = progress.apply(startProgress(), batchEvent([call('a'), call('b'), call('c', 'grep')]))
  const view = viewOf(first)
  for (const pendingCounts of [null, [], [3], [2, 1, 0], [3, 0], [1, 1], [4, -1], [1.5, 1.5], ['2', 1], [, 3]]) {
    assert.throws(() => progress.wire.viewSchema.parse({ ...view, pendingCounts }))
  }
  assert.throws(() => progress.stateSchema.parse({ ...first, view: { ...view, pendingCounts: [1, 2] } }))
  for (const item of [{ id: 'a', kind: 'private' }, { id: 'a', kind: 'web' }, { id: 'b', kind: 'read' },
    { id: '', kind: 'read' }, { id: 'a', kind: 'read', text: 'private' }, null]) {
    assert.throws(() => progress.stateSchema.parse({ ...first, pending: [item, ...first.pending.slice(1)] }))
  }
})

test('quiet batches carry only one completed anonymous summary and never cross a note or turn', () => {
  const before = [batchEvent([call('private-1'), call('private-2', 'grep'), call('private-3', 'secret-tool')]),
    resultEvent('private-3', { error: { name: 'AbortError', code: 'ABORTED' } }),
    resultEvent('private-2', { error: { name: 'Other', message: 'sensitive' } })].reduce(progress.apply, startProgress())
  const step2 = batchEvent([call('b', 'web_fetch')], { step: 2 }, 200)
  assert.equal(viewOf(progress.apply(before, step2)).previous, null, 'unfinished calls do not count as returned')
  const settled = progress.apply(before, resultEvent('private-1'))
  const second = progress.apply(settled, step2)
  const view = viewOf(second)
  assert.deepEqual(view.previous, { categories: ['read', 'find', 'other'], total: 3, failed: 1, cancelled: 1 })
  assert.doesNotMatch(JSON.stringify(view), /secret|sensitive|private|web_fetch/)
  assert.equal(view.failed + view.cancelled, 0)
  const checkpoint = progress.stateSchema.parse(JSON.parse(JSON.stringify(second)))
  const done = progress.apply(checkpoint, resultEvent('b', { step: 2 }))
  const third = progress.apply(done, batchEvent([call('c')], { step: 3 }))
  assert.deepEqual(viewOf(third).previous, { categories: ['web'], total: 1, failed: 0, cancelled: 0 })
  for (const change of [{ total: 0 }, { total: 4 }, { cancelled: 3 }, { failed: -1 }, { previous: null },
    { text: 'private' }, { categories: ['private'] }, { categories: ['find', 'find'] }]) {
    assert.throws(() => progress.wire.viewSchema.parse({ ...view, previous: { ...view.previous, ...change } }))
  }
  const note = progress.apply(settled, batchEvent([{ type: 'text', text: '读过三份表。' }, call('d')], { step: 2 }))
  assert.equal(viewOf(note).previous, null)
  const after = progress.apply(note, resultEvent('d', { step: 2 }))
  assert.equal(viewOf(progress.apply(after, batchEvent([call('e')], { step: 3 }))).previous, null)
  const nextTurn = progress.apply(settled, progressEvent('turn/start', { turn: 2 }))
  assert.equal(viewOf(progress.apply(nextTurn, batchEvent([call('f')], { turn: 2 }))).previous, null)
})

test('the reveal window continues across quiet batches but elapsed time belongs to this batch only', () => {
  const first = progress.apply(startProgress(), batchEvent([call('a')], {}, 10))
  const settled = progress.apply(first, resultEvent('a'))
  const saved = progress.stateSchema.parse(JSON.parse(JSON.stringify(settled)))
  const second = progress.apply(saved, batchEvent([call('b')], { step: 2 }, 700))
  const view = viewOf(second)
  assert.equal(view.startedAt, 1700)
  assert.equal(view.graceStartedAt, 1010, 'a remount after a checkpoint preserves the earlier reveal')
  assert.equal(view.done, 0)
  assert.equal(view.turnTotal, 2)
  assert.equal(viewOf(saved).startedAt, 1010, 'the prior snapshot is immutable')
  const complete = progress.apply(second, resultEvent('b', { step: 2 }))
  assert.equal(viewOf(progress.apply(complete, batchEvent([call('c')], { step: 3 }, 900))).graceStartedAt, 1010)
  const rolledBack = progress.apply(complete, batchEvent([call('c')], { step: 3 }, 1))
  assert.equal(viewOf(rolledBack).graceStartedAt, 1001, 'clock corrections never put the reveal start in the future')
})

test('an error bypasses the delay through the quiet stretch, not through a note or turn boundary', () => {
  const pending = progress.apply(startProgress(), batchEvent([call('a')], {}, 10))
  const failed = progress.apply(pending, resultEvent('a', { error: { code: 'FAILED' } }))
  const next = progress.apply(failed, batchEvent([call('b')], { step: 2 }, 30))
  assert.equal(viewOf(next).graceStartedAt, null)
  assert.equal(viewOf(next).failed, 0, 'previous errors are not failures of the current batch')
  const settled = progress.apply(next, resultEvent('b', { step: 2 }))
  const note = { type: 'text', text: 'Found both records.' }
  for (const boundary of [batchEvent([note, call('c')], { step: 3 }, 40),
    batchEvent([note], { step: 3 }, 40)]) {
    const after = progress.apply(settled, boundary)
    assert.equal(viewOf(after)?.graceStartedAt ?? null, null)
    assert.equal(viewOf(progress.apply(after, batchEvent([call('d')], { step: 4 }, 60))).graceStartedAt, 1060)
  }
  const reset = progress.apply(settled, progressEvent('turn/start', { turn: 2 }))
  assert.equal(viewOf(progress.apply(reset, batchEvent([call('e')], { turn: 2 }, 80))).graceStartedAt, 1080)
})

test('a model retry keeps completed silent work visible until text or an explicit end', () => {
  const batch = progress.apply(startProgress(), batchEvent([call('a')]))
  const done = progress.apply(batch, resultEvent('a'))
  const attempt = progressEvent('assistant/attempt', { step: 2 })
  assert.equal(progress.apply(done, attempt), done)
  const retry = progress.apply(done, progressEvent('llm/retry', { step: 2 }))
  assert.equal(viewOf(retry).done, 1)
  assert.equal(viewOf(progress.apply(retry, batchEvent([call('b')], { step: 2 }, 650))).graceStartedAt, 1000)
  assert.equal(viewOf(progress.apply(retry, batchEvent([{ type: 'text', text: '结果如下。' }], { step: 2 }))), null)
  assert.equal(viewOf(progress.apply(retry, progressEvent('turn/end'))), null)
  assert.equal(viewOf(progress.apply(batch, attempt)), null, 'never keep stale pending work')
})

test('a reasoning-only step keeps the last settled batch until an actual reply or turn end', () => {
  const hidden = { type: 'reasoning', get text() { throw new Error('reasoning must not be read') } }
  const pending = progress.apply(startProgress(), batchEvent([hidden, call('a')]))
  const silent = batchEvent([hidden], { step: 2 })
  assert.equal(viewOf(progress.apply(pending, silent)), null, 'never carry pending calls into another step')
  assert.equal(viewOf(progress.apply(startProgress(), silent)), null, 'no invented activity before the first tool')
  for (const failed of [0, 1]) {
    const settled = progress.apply(pending, resultEvent('a', failed ? { error: { code: 'FAILED' } } : {}))
    const intermediate = progress.apply(settled, silent)
    assert.equal(viewOf(intermediate), viewOf(settled), 'no new view, announcement or clock for a private-only step')
    assert.equal(intermediate.step, 2, 'advance the replay cursor independently of the displayed batch')
    assert.equal(viewOf(intermediate).step, 1)
    assert.throws(() => progress.stateSchema.parse({ ...intermediate, step: 0 }))
    const restored = progress.stateSchema.parse(JSON.parse(JSON.stringify(intermediate)))
    for (const stale of [silent, batchEvent([call('late')], { step: 2 }), resultEvent('a'),
      progressEvent('step/end', { step: 2 }), progressEvent('assistant/attempt', { step: 3 })]) {
      assert.equal(progress.apply(restored, stale), restored)
    }
    const quiet = progress.apply(restored, batchEvent([hidden, { type: 'text', text: '  ' }], { step: 3 }))
    assert.equal(viewOf(quiet), viewOf(restored))
    const next = viewOf(progress.apply(quiet, batchEvent([hidden, call('b', 'grep')], { step: 4 }, 800)))
    assert.equal(next.graceStartedAt, failed ? null : 1000)
    assert.equal(next.startedAt, 1800)
    assert.deepEqual(next.previous, { categories: ['read'], total: 1, failed, cancelled: 0 })
    assert.equal(next.turnTotal, 2)
    for (const end of [batchEvent([hidden, { type: 'text', text: 'OK' }], { step: 4 }),
      batchEvent([hidden, { type: 'image' }], { step: 4 }), batchEvent([hidden], { step: 4, interrupted: true }),
      progressEvent('turn/end'), progressEvent('turn/start', { turn: 2 })]) {
      assert.equal(viewOf(progress.apply(quiet, end)), null)
    }
  }
  assert.ok(progress.stateVersion > 10, 'old checkpoints would forget the last settled batch')
})

test('progress stays private, validates checkpoints, and can resume mid-batch', () => {
  const first = progress.apply(startProgress(), batchEvent([
    { type: 'reasoning', get text() { throw new Error('must not inspect reasoning') } },
    { type: 'text', text: 'OK!' }, call('private-id', 'private-name'), call('r1'), call('r2', 'web_fetch'),
  ]))
  const prefix = progress.apply(first, resultEvent('r1'))
  const view = viewOf(prefix)
  assert.equal(view.narrated, false)
  assert.deepEqual(view.categories, ['read', 'web', 'other'])
  assert.doesNotMatch(JSON.stringify(view), /private|OK!|web_fetch/)
  assert.doesNotMatch(JSON.stringify(prefix), /private-name|private arguments|OK!/)
  const restored = progress.stateSchema.parse(JSON.parse(JSON.stringify(prefix)))
  const suffix = [resultEvent('private-id'), resultEvent('r2')]
  assert.deepEqual(suffix.reduce(progress.apply, restored), suffix.reduce(progress.apply, prefix))
  for (const bad of [{ ...view, done: 4 }, { ...view, categories: ['private-name'] },
    { ...view, graceStartedAt: -1 }, { ...view, graceStartedAt: view.startedAt + 1 },
    { ...view, graceStartedAt: 'private' }, { ...view, narrated: true }, { ...view, failed: 1 },
    { ...view, failed: 2 }, { ...view, categories: ['read', 'read'] }, { ...view, text: 'private' }]) {
    assert.throws(() => progress.wire.viewSchema.parse(bad))
  }
  for (const bad of [{ ...prefix, pending: ['r1', 'r1'] }, { ...prefix, step: 2 }, { ...prefix, pending: [] }]) {
    assert.throws(() => progress.stateSchema.parse(bad))
  }
})

test('progress cannot leak into a fork, another session, or a later turn', () => {
  const parent = progress.apply(startProgress(), batchEvent([call('r')]))
  const other = startProgress()
  let fork = progress.init({ origin: 'subagent' }, 3)
  for (const event of [progressEvent('turn/start', {}, 0), batchEvent([call('r')], {}, 1), resultEvent('r')]) {
    assert.equal(progress.apply(fork, event), fork)
  }
  assert.equal(viewOf(fork), null)
  fork = progress.apply(fork, progressEvent('turn/start', { turn: 2 }, 3))
  fork = progress.apply(fork, batchEvent([call('r', 'subagent')], { turn: 2 }, 4))
  assert.deepEqual(viewOf(fork).categories, ['delegate'])
  assert.deepEqual(viewOf(parent).categories, ['read'])
  assert.equal(viewOf(other), null)
  assert.equal(viewOf(progress.apply(parent, progressEvent('turn/start', { turn: 2 }))), null)
  assert.equal(progress.apply(parent, progressEvent('turn/start')), parent)
})

test('a mid-turn fork ignores the inherited batch, synthetic cleanup and the parent clock', () => {
  const initial = progress.init({ origin: 'subagent' }, 4)
  const inherited = [
    progressEvent('turn/start', {}, 0), batchEvent([call('parent')], {}, 1),
    { ...resultEvent('parent'), seq: 2 }, batchEvent([call('fork', 'subagent_fork')], { step: 2 }, 3),
  ]
  const tail = [
    { ...resultEvent('fork', { step: 2 }), seq: 4 },
    progressEvent('turn/end', { reason: { kind: 'forked' } }, 5),
  ]
  const cleared = [...inherited, ...tail].reduce(progress.apply, initial)
  assert.equal(cleared, initial)
  const own = progress.apply(cleared, progressEvent('turn/start', { turn: 2 }, 6))
  const child = viewOf(progress.apply(own, batchEvent([call('child')], { turn: 2 }, 7)))
  assert.equal(child.turnTotal, 1)
  assert.equal(child.startedAt, 1007)
  assert.equal(child.graceStartedAt, 1007)
  assert.deepEqual(child.categories, ['read'])
})

test('end, cancel, interrupted outputs, and incomplete results clear a stale strip', () => {
  const pending = progress.apply(startProgress(), batchEvent([call('a')]))
  for (const reason of ['completed', 'error', 'aborted', 'interrupted', 'blocked', 'max-tokens', 'forked']) {
    const ended = progress.apply(pending, progressEvent('turn/end', { reason: { kind: reason } }))
    assert.equal(viewOf(ended), null)
    assert.deepEqual(ended.pending, [])
    assert.equal(progress.apply(ended, resultEvent('a')), ended)
  }
  for (const event of [progressEvent('step/end'), batchEvent([], { step: 2, interrupted: true }),
    batchEvent([{ type: 'text', text: 'Answer' }], { step: 2 }), batchEvent([call('')], { step: 2 }),
    batchEvent([call('r'), call('r')], { step: 2 }), progressEvent('assistant/attempt', { step: 2 })]) {
    assert.equal(viewOf(progress.apply(pending, event)), null)
  }
  const retry = progress.apply(pending, progressEvent('assistant/attempt', { step: 2 }))
  assert.equal(viewOf(progress.apply(retry, batchEvent([call('b')], { step: 2 }))).turnTotal, 2)
})

test('late visible prose suppresses the dock but never counts as an opening', () => {
  const late = batchEvent([call('a'), { type: 'text', text: '已查到结果。' }])
  assert.equal(inspectStep(late.data.message).hasNote, false)
  const state = progress.apply(startProgress(), late)
  assert.equal(viewOf(state).narrated, true)
  const next = progress.apply(state, batchEvent([call('b')], { step: 2 }))
  assert.equal(viewOf(next).narrated, false)
  assert.equal(viewOf(next).turnTotal, 2)
})

// --- runner ---------------------------------------------------------------

let failed = 0
for (const { title, fn } of tests) {
  try {
    await fn()
    console.log(`ok   - ${title}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL - ${title}`)
    console.error(error)
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`)
if (failed > 0) process.exitCode = 1
