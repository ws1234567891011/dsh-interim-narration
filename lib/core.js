/**
 * dsh-interim-narration — pure prompt/config/wiring logic.
 *
 * Everything that does not need a DSH-specific module lives here: the prompt
 * text, config validation, volatile-reference unwrapping, the debug log, and the
 * Cordis `apply` function. The host half (./index.js) only adds the schemastery
 * `Config` schema on top of this module, so the smoke tests can import this file
 * with plain Node (no `@deepseek-ai/*` resolution required).
 *
 * @module dsh-interim-narration/core
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FOLD_PATCH_ROUTE, foldPatchHandler } from './fold-patch.js'
import { inspectStep, progressProjection } from './progress.js'

/** Package name used in diagnostics. */
export const PLUGIN = 'dsh-interim-narration'

/** Section name in the prompt registry (stable id, not user-visible). */
export const SECTION_NAME = 'narration:interim'

/** Default section order: after the tool documentation, before deliverable guidance. */
export const DEFAULT_ORDER = 8950

/** How long a narration note may get: sentence budget per `style`. */
export const STYLES = ['concise', 'standard', 'verbose']

/** Default sentence budgets for each style. */
export const STYLE_SENTENCES = { concise: 2, standard: 3, verbose: 5 }

/** Default `style`. */
export const DEFAULT_STYLE = 'standard'

/** Default `maxSentences` (the `standard` budget). */
export const DEFAULT_MAX_SENTENCES = STYLE_SENTENCES[DEFAULT_STYLE]

/** Maximum total calls in a short task that may skip intermediate notes. */
export const DEFAULT_MIN_TOOL_CALLS = 2

/** Default for the "say your understanding and plan before the first tool call" rule. */
export const DEFAULT_ANNOUNCE_PLAN = true

/**
 * Name of the short reminder section.
 *
 * Long turns drift: the main contract sits after the tool documentation and is
 * easy to forget once a chain of tool calls starts. The reminder is a second,
 * much shorter section registered near the end of the system prompt (right
 * before the deployment persona suffix) so the rule is the last thing the model
 * reads.
 */
export const REMINDER_SECTION_NAME = 'narration:interim-reminder'

/** Order of the reminder section: after everything else, before the persona suffix. */
export const DEFAULT_REMINDER_ORDER = 10150

/** Default for the reminder toggle. */
export const DEFAULT_REMINDER = true

/**
 * Default for the mechanism-level enforcement toggle.
 *
 * The prompt can only ask; it cannot see what happened. With `enforce` on, the
 * plugin watches the session events and makes the reminder escalate after a tool
 * step that carried no narration — so a drifting turn gets a sharper note before
 * the next model call instead of only a static rule.
 */
export const DEFAULT_ENFORCE = true

/** Default number of consecutive silent tool steps before the reminder escalates. */
export const DEFAULT_ESCALATE_AFTER = 1
const FOLLOW_UP_GAP = 3

/** Installed plugin version. Kept in lockstep with package.json by a test. */
export const VERSION = '1.10.7'

/** Route the settings page uses to compare the installed version with npm. */
export const META_ROUTE = '/dsh-interim-narration/meta'

/** Who the narration contract applies to: every agent, or the main agent only. */
export const SUBAGENT_MODES = ['inherit', 'skip']
export const DEFAULT_SUBAGENTS = 'inherit'

/** Wording languages with built-in templates. */
export const LANGUAGES = ['zh', 'en']

/** Sessions the tracker keeps before dropping the least recently used state. */
export const MAX_TRACKED_SESSIONS = 200

/** Built-in contract sizes: the compact one is the same rules, shorter prose. */
export const CONTRACTS = ['full', 'compact']

/** Default contract size; `compact` saves prompt tokens at the cost of detail. */
export const DEFAULT_CONTRACT = 'full'

// The opening is short even in verbose mode. A one-sentence limit applies
// everywhere, including the last reminder. Never ask for a 1–1 sentence range.
function budget(max, english = false) {
  if (max === 1) return english ? 'one sentence' : '1 句'
  return english ? `1–${max} sentences` : `1–${max} 句`
}

// The model knows the next batch before the host does. Keep this condition
// static so reaching the limit alone doesn't change the prompt or trigger a call.
function nextBatch(min, english = false) {
  if (!min) return ''
  return english
    ? `If the next batch brings this turn's total above ${min} tool call${min === 1 ? '' : 's'}, `
    : `算上下一批，本轮累计超过 ${min} 次工具调用时，`
}

function zhCadence({ announcePlan, maxSentences: max, minToolCalls: min }) {
  const opening = announcePlan
    ? `- 本轮第一次调用工具前，先用 ${budget(Math.min(max, 2))}正文开场，告诉用户目标和第一步是什么。`
    : ''
  const short = min > 0 ? `- 简单任务（不超过 ${min} 次工具调用）${announcePlan ? '可以省略中间叙述，但开场仍要保留。' : '可以直接给最终回答，不必叙述。'}` : ''
  return [
    '- 不用工具就直接回答，不加开场或进度说明。', opening, short,
    `- 硬性要求：${nextBatch(min) || '使用工具时，'}不允许「工具调用 → 工具调用」全程静默。每批工具调用结束后，若有新进展，在下一批前用 ${budget(max)}正文说明结果和下一步。并行调用分别计数，整批只说明一次。`,
    '- 需要说明时，在同一次回复中先发用户可见的正文，再调用工具。不要把说明写进工具参数或思考，不要输出通道标签。',
    '- 工具描述、状态行和「继续」都不算说明。没有变化不重复报；完成就直接给答案。',
  ].filter(Boolean).join('\n')
}

function enCadence({ announcePlan, maxSentences: max, minToolCalls: min }) {
  const opening = announcePlan
    ? `- If tools are needed, before the first tool call open with ${budget(Math.min(max, 2), true)}: how you understand the task, your plan and first step.`
    : ''
  const short = min > 0 ? `- Simple tasks (${min} tool call${min === 1 ? '' : 's'} or fewer) may ${announcePlan ? 'skip intermediate notes but keep the opening.' : 'go straight to the final answer without narration.'}` : ''
  return [
    '- Without tools, answer directly. No opening or progress note.', opening, short,
    `- Hard requirement: ${nextBatch(min, true) || 'When using tools, '}never chain tool calls in complete silence. If there is news, report the result and next step in ${budget(max, true)} before the next batch. Count parallel calls separately but give one note for the batch.`,
    '- When a note is due, in the same response send public assistant text first, then call the tool. Use ordinary prose, not reasoning or tool arguments. No channel labels.',
    '- Tool descriptions, status rows and “continuing” do not count. Skip repeats; when done, answer directly.',
  ].filter(Boolean).join('\n')
}

/** Build the Chinese (default) instruction text. */
export function zhText(opts) {
  const styleLine =
    opts.style === 'concise'
      ? '- 更简：只讲结论和下一步，不展开原因，能一句说完就一句。'
      : opts.style === 'verbose'
        ? '- 更详：补充关键依据、数字和风险判断，让用户不用翻工具行也能跟上判断。'
        : '- 详略：先给结论，再给必要依据；宁可短，不要长。'
  const blockerLine = opts.reportBlockers
    ? '- 失败、受阻或计划变更：先说事实和影响，再说怎么调整；不要沉默执行，也不要编造成功。'
    : ''
  const steeringLine = opts.ackSteering ? '- 用户中途插话：先用一句话回应他的问题或要求，再继续当前工作。' : ''
  const openingHint = opts.announcePlan
    ? '- 开场段落要给出判断和计划（做什么、为什么这么做、先做哪一步），不要只复述用户的话。'
    : ''

  return `## 过程叙述（边做边说）

用户要在聊天里看到工作进展。只报告已确认的事实和接下来的行动。

### 什么时候说
${zhCadence(opts)}
- 长时间等待或批量修改前，简短说明原因；已经交代过就不用重复。

### 说什么
${openingHint ? `${openingHint}\n` : ''}- 刚完成什么、得出什么结论（关键数字、文件名、判定）；接下来做什么、为什么这样做。
- 只写新增信息；不要复述计划、不要复读工具输出、不要重复上一段说过的内容。
- 不复述内部推理。没有结果时，说清当前阻碍或下一步，不编造发现。
- 避免空话（「好的，我继续」「现在处理下一部分」这类没有信息量的句子不要单独成段）。
${styleLine}
${blockerLine}
${steeringLine}
- 委派子代理/并行任务：说明委派了什么、你自己同时做什么、什么时候汇总。

### 怎么写
- 普通段落，不使用标题、列表、加粗、代码块；每段开头直接给结论或动作。
- 用与用户相同的语言；写在正常回复正文里，不要写进思考（reasoning）内容。
- 过程叙述是给用户看的过程说明，不是最终答案：任务完成后照常输出完整、独立的最终回答。
- 最终回答只写结论、交付物和必要的使用说明；不要把过程叙述或思考过程在最终回答里再说一遍。
`.replace(/\n{3,}/g, '\n\n')
}

/** Build the English instruction text. */
export function enText(opts) {
  const styleLine =
    opts.style === 'concise'
      ? '- Be brief: conclusion and next step only, one sentence when possible.'
      : opts.style === 'verbose'
        ? '- Be thorough: add the key evidence, numbers, and risk judgment so the user can follow without reading the tool rows.'
        : '- Prefer the conclusion first, then only the evidence that is needed.'
  const blockerLine = opts.reportBlockers
    ? '- Failures, blockers, or plan changes: state the fact and impact first, then how you adapt. Do not go silent, and never claim success you did not get.'
    : ''
  const steeringLine = opts.ackSteering
    ? '- When the user interjects: answer their point in one sentence, then continue the work.'
    : ''
  const openingHint = opts.announcePlan
    ? '- The opening note should carry your judgment and plan (what, why, which step first), not a restatement of the user message.'
    : ''

  return `## Interim narration (narrate while you work)

The user wants progress in the conversation. Report verifiable facts and the next action.

### When to narrate
${enCadence(opts)}
- Briefly explain a long wait or a batch edit beforehand unless already covered.

### What to say
${openingHint ? `${openingHint}\n` : ''}- What you just finished and concluded (key numbers, file names, verdicts); what comes next and why.
- Only new information: do not restate the plan, re-read tool output, or repeat the previous note.
- Do not restate private reasoning. If there is no result yet, report a blocker or the next step instead of inventing a finding.
- Avoid filler ("Okay, continuing", "Now the next part"): it carries no information.
${styleLine}
${blockerLine}
${steeringLine}
- Subagents/parallel work: say what you delegated, what you do meanwhile, and when you will merge results.

### How to write it
- Plain paragraphs: no headings, lists, bold, or code blocks; open each paragraph with the conclusion or the action.
- Use the same language as the user; put it in ordinary reply text, never inside reasoning.
- Narration is a progress note, not the final answer: finish with a complete, standalone answer.
- The final answer carries conclusions, deliverables, and necessary instructions only; never restate the narration or your reasoning in it.
`.replace(/\n{3,}/g, '\n\n')
}

/**
 * Compact Chinese contract: the same rules with less prose.
 *
 * Every option still changes the text, so a compact install behaves like the
 * full one; only the explanatory sentences are dropped. Aim for roughly half
 * the characters of {@link zhText}, which is the point of the contract preset.
 */
export function zhCompact(opts) {
  const styleLine =
    opts.style === 'concise'
      ? '- 更简：只讲结论和下一步。'
      : opts.style === 'verbose'
        ? '- 更详：补关键依据、数字和风险判断。'
        : '- 先结论，再必要依据。'
  const blockerLine = opts.reportBlockers ? '- 失败或改变计划：先说事实和影响，再说怎么调整。' : ''
  const steeringLine = opts.ackSteering ? '- 用户插话：先一句话回应，再继续原工作。' : ''

  return `## 过程叙述（边做边说）

${zhCadence(opts)}
- 长等待、批量修改或并行委派前简短说明，已说过不重复。
${styleLine}
${blockerLine}
${steeringLine}
- 用用户的语言写普通段落，不复述思考。最终回答独立完整，不再重复过程。
`.replace(/\n{3,}/g, '\n\n')
}

/** Compact English contract: the same rules with less prose. */
export function enCompact(opts) {
  const styleLine =
    opts.style === 'concise'
      ? '- Be brief: conclusion and next step.'
      : opts.style === 'verbose'
        ? '- Be thorough: key evidence, numbers, risk judgment.'
        : '- Conclusion first, then only the needed evidence.'
  const blockerLine = opts.reportBlockers ? '- Failures or plan changes: state the fact and impact first, then how you adapt.' : ''
  const steeringLine = opts.ackSteering ? '- User interjects: answer in one sentence, then continue.' : ''

  return `## Interim narration (narrate while you work)

${enCadence(opts)}
- Briefly explain long waits, batch edits or delegation in advance unless already covered.
${styleLine}
${blockerLine}
${steeringLine}
- Use plain paragraphs in the user's language. Never restate reasoning. The final answer stands alone and does not repeat the narration.
`.replace(/\n{3,}/g, '\n\n')
}

/** Short Chinese reminder registered near the end of the system prompt. */
export function zhReminder(opts) {
  const min = opts.minToolCalls ?? DEFAULT_MIN_TOOL_CALLS
  const opening = opts.announcePlan
    ? `调用第一个工具之前，用 ${budget(Math.min(opts.maxSentences ?? 2, 2))}正文说清目标和第一步。`
    : ''
  return `## 过程叙述提醒

${opening}${nextBatch(min)}在批次间用 ${budget(opts.maxSentences ?? DEFAULT_MAX_SENTENCES)}正文交代新进展和下一步。需要汇报时，先发用户可见的正文，再调用工具，两者在同一次回复里。没有新信息不重复；完成就直接给答案。
`
}

/** Short English reminder registered near the end of the system prompt. */
export function enReminder(opts) {
  const min = opts.minToolCalls ?? DEFAULT_MIN_TOOL_CALLS
  const opening = opts.announcePlan
    ? `Before the first tool call, state the goal and first step in ${budget(Math.min(opts.maxSentences ?? 2, 2), true)}. `
    : ''
  return `## Narration reminder

${opening}${min ? nextBatch(min, true) + 'report' : 'Report'} new progress and the next step between batches in ${budget(opts.maxSentences ?? DEFAULT_MAX_SENTENCES, true)} of plain text. When due, send public text first, then call the tool in the same response. Skip repeats. When done, give the answer directly.
`
}

/**
 * Extra Chinese line appended to the reminder after silent tool steps.
 *
 * Keep the text fixed between bounded updates, even in long turns.
 */
export function zhEscalation() {
  return '- 注意：最近一轮出现过工具调用前没有正文说明的情况。若还要用工具，先用一句正文告诉用户已确认的结果、阻碍或下一步，再调用工具；已说明或只剩最终回答时跳过。'
}

/** Extra English line appended to the reminder after silent tool steps. */
export function enEscalation() {
  return '- Note: a recent turn called a tool without any narration. If you need more tools, send one public sentence about a verified result, blocker or next step first. Skip if already covered or ready to answer.'
}

function followUp(english) {
  return english
    ? '- Progress check: before using more tools, write one visible sentence with a verified result or blocker and the next action. No recap if ready to answer.'
    : '- 进度检查：若还要用工具，先用一句可见正文告诉用户刚确认的结果或遇到的阻碍，以及下一步要做什么。只剩最终回答时跳过。'
}

function renewal(english) {
  return english
    ? '- Progress update: if you still need tools, briefly report what changed since your last note and what you will check next. Skip repeats; if finished, answer directly.'
    : '- 进展接续：如果还要用工具，先用一句正文说清上次说明后有什么新发现、接下来查什么。没有变化不重复；已完成就直接给答案。'
}

// A short task may skip intermediate notes, but not an enabled opening.
function noteDue(config, toolCalls, missedOpening) {
  return (config.announcePlan && missedOpening) || toolCalls > config.minToolCalls
}

/**
 * The exact reminder text for the resolved config.
 *
 * @param config - resolved config.
 * @param options - Simulate a silent streak. By default each step makes one
 *   call, starting without an opening. For parallel batches, give the total
 *   toolCalls and the cumulative callsBeforeLastThree. Without that split
 *   the simulation assumes one call in each of the last three batches.
 */
export function buildReminderText(config, options = {}) {
  const { language, silentSteps = 0, toolCalls = silentSteps, missedOpening = true } = options
  const escalated = config.enforce && Number.isFinite(silentSteps) && silentSteps >= config.escalateAfter &&
    noteDue(config, toolCalls, missedOpening)
  const before = options.callsBeforeLastThree ?? toolCalls - FOLLOW_UP_GAP
  const follow = escalated && silentSteps >= config.escalateAfter + FOLLOW_UP_GAP &&
    noteDue(config, before, missedOpening)
  return renderReminder(config, language, follow ? 2 : escalated ? 1 : 0)
}

function renderReminder(config, language, level) {
  const useEnglish = resolveLanguage(config, language) === 'en'
  const base = useEnglish ? enReminder(config) : zhReminder(config)
  if (!level) return base
  const escalation = level === 3 ? renewal(useEnglish) : level === 2 ? followUp(useEnglish)
    : useEnglish ? enEscalation() : zhEscalation()
  return `${base.trimEnd()}\n${escalation}\n`
}

/** Read the whole raw config as a plain object, rejecting non-objects. */
function asConfigObject(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${PLUGIN}: config must be a mapping/object`)
  }
  return raw
}

/**
 * Whether this prompt-assembly context belongs to a subagent session.
 *
 * Side and rewind sessions also have parents. Prefer the explicit origin;
 * use parent/depth only for older hosts without a session origin.
 */
export function isSubagentContext(context) {
  const session = context?.session ?? context?.agent?.session
  const header = session?.header
  if (header !== null && typeof header === 'object') {
    if (header.origin != null) return header.origin === 'subagent'
    if (header.parentSession !== undefined && header.parentSession !== null) return true
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  }
  if (session?.parentSessionId !== undefined && session.parentSessionId !== null) return true
  return false
}

function fail(field, expectation, value) {
  throw new Error(`${PLUGIN}: config.${field} must be ${expectation} (got ${JSON.stringify(value)})`)
}

/**
 * Validate the plugin config from the bundle patch / profile patch.
 * Every field is optional; unknown fields are ignored on purpose so a newer
 * patch does not break an older install.
 *
 * @param raw - the raw `config` value the loader passed to `apply`, or a plain
 *   object read back from the volatile configuration references.
 */
export function resolveConfig(raw) {
  const c = asConfigObject(raw)

  const enabled = c.enabled === undefined ? true : c.enabled
  if (typeof enabled !== 'boolean') fail('enabled', 'a boolean', c.enabled)

  const liveProgress = c.liveProgress === undefined ? true : c.liveProgress
  if (typeof liveProgress !== 'boolean') fail('liveProgress', 'a boolean', c.liveProgress)

  const longWaitProgress = c.longWaitProgress === undefined ? false : c.longWaitProgress
  if (typeof longWaitProgress !== 'boolean') fail('longWaitProgress', 'a boolean', c.longWaitProgress)

  const order = c.order === undefined ? DEFAULT_ORDER : c.order
  if (typeof order !== 'number' || !Number.isFinite(order)) fail('order', 'a finite number', c.order)

  const style = c.style === undefined ? DEFAULT_STYLE : c.style
  if (!STYLES.includes(style)) fail('style', `one of ${STYLES.join(' | ')}`, c.style)

  // `0` (the schema default) means "follow the style budget"; explicit 1–10 wins.
  const configuredMaxSentences = c.maxSentences === undefined ? 0 : c.maxSentences
  if (!Number.isInteger(configuredMaxSentences) || configuredMaxSentences < 0 || configuredMaxSentences > 10) {
    fail('maxSentences', 'an integer between 0 and 10 (0 = follow style)', c.maxSentences)
  }
  const maxSentences = configuredMaxSentences === 0 ? STYLE_SENTENCES[style] : configuredMaxSentences

  const minToolCalls = c.minToolCalls === undefined ? DEFAULT_MIN_TOOL_CALLS : c.minToolCalls
  if (!Number.isInteger(minToolCalls) || minToolCalls < 0 || minToolCalls > 10) {
    fail('minToolCalls', 'an integer between 0 and 10', c.minToolCalls)
  }

  const language = c.language === undefined ? 'auto' : c.language
  if (typeof language !== 'string' || language.trim() === '') fail('language', 'a non-empty string', c.language)

  const reportBlockers = c.reportBlockers === undefined ? true : c.reportBlockers
  if (typeof reportBlockers !== 'boolean') fail('reportBlockers', 'a boolean', c.reportBlockers)

  const ackSteering = c.ackSteering === undefined ? true : c.ackSteering
  if (typeof ackSteering !== 'boolean') fail('ackSteering', 'a boolean', c.ackSteering)

  const announcePlan = c.announcePlan === undefined ? DEFAULT_ANNOUNCE_PLAN : c.announcePlan
  if (typeof announcePlan !== 'boolean') fail('announcePlan', 'a boolean', c.announcePlan)

  const contract = c.contract === undefined ? DEFAULT_CONTRACT : c.contract
  if (!CONTRACTS.includes(contract)) fail('contract', `one of ${CONTRACTS.join(' | ')}`, c.contract)

  const reminder = c.reminder === undefined ? DEFAULT_REMINDER : c.reminder
  if (typeof reminder !== 'boolean') fail('reminder', 'a boolean', c.reminder)

  const enforce = c.enforce === undefined ? DEFAULT_ENFORCE : c.enforce
  if (typeof enforce !== 'boolean') fail('enforce', 'a boolean', c.enforce)

  const escalateAfter = c.escalateAfter === undefined ? DEFAULT_ESCALATE_AFTER : c.escalateAfter
  if (!Number.isInteger(escalateAfter) || escalateAfter < 1 || escalateAfter > 5) {
    fail('escalateAfter', 'an integer between 1 and 5', c.escalateAfter)
  }

  const subagents = c.subagents === undefined ? DEFAULT_SUBAGENTS : c.subagents
  if (!SUBAGENT_MODES.includes(subagents)) fail('subagents', `one of ${SUBAGENT_MODES.join(' | ')}`, c.subagents)

  if (c.text !== undefined && typeof c.text !== 'string') fail('text', 'a string', c.text)
  if (c.extra !== undefined && typeof c.extra !== 'string') fail('extra', 'a string', c.extra)

  const debug = c.debug === undefined ? false : c.debug
  if (typeof debug !== 'boolean') fail('debug', 'a boolean', c.debug)

  if (c.logFile !== undefined && typeof c.logFile !== 'string') fail('logFile', 'a string', c.logFile)
  if (c.foldPatchAsar !== undefined && typeof c.foldPatchAsar !== 'string') {
    fail('foldPatchAsar', 'a string (empty = auto-detect)', c.foldPatchAsar)
  }

  return {
    enabled,
    liveProgress,
    longWaitProgress,
    order,
    style,
    maxSentences,
    minToolCalls,
    language,
    reportBlockers,
    ackSteering,
    announcePlan,
    contract,
    reminder,
    enforce,
    escalateAfter,
    subagents,
    text: c.text,
    extra: c.extra,
    debug,
    // Normalised: every consumer calls `.trim()` on it, and a config built
    // without the schema defaults (tests, hand-written rows, future fields)
    // would otherwise throw during mount.
    logFile: typeof c.logFile === 'string' ? c.logFile : '',
    foldPatchAsar: c.foldPatchAsar,
  }
}

/**
 * The exact text registered as the prompt section.
 * A user-supplied `text` replaces the built-in wording; `extra` is appended.
 */
export function buildSectionText(config, options = {}) {
  let body
  if (typeof config.text === 'string' && config.text.trim() !== '') {
    body = config.text
  } else {
    body = buildBuiltInText(config, options)
  }
  if (typeof config.extra === 'string' && config.extra.trim() !== '') {
    body = `${body}\n${config.extra.trim()}\n`
  }
  return body
}

/**
 * Built-in wording for the resolved config.
 *
 * @param config - resolved config.
 * @param options - `{ language }` may override the wording language (the
 *   session-detected language used by `language: auto`).
 */
export function buildBuiltInText(config, options = {}) {
  const useEnglish = resolveLanguage(config, options.language) === 'en'
  const opts = {
    maxSentences: config.maxSentences,
    minToolCalls: config.minToolCalls,
    style: config.style,
    reportBlockers: config.reportBlockers,
    ackSteering: config.ackSteering,
    announcePlan: config.announcePlan,
    language: config.language,
  }
  return useEnglish
    ? config.contract === 'compact'
      ? enCompact(opts)
      : enText(opts)
    : config.contract === 'compact'
      ? zhCompact(opts)
      : zhText(opts)
}

/**
 * Both injected texts, plus the size figures the settings page preview shows.
 *
 * The client half inlines the same two builders; `test/client-smoke.mjs` compares
 * its output against this function so the two copies cannot drift silently.
 *
 * @param config - resolved config.
 * @param options - `{ language, silentSteps }` like the section builders.
 */
export function buildPreview(config, options = {}) {
  // Mirror what `apply()` actually injects: a disabled plugin contributes an
  // empty section, and `reminder: false` contributes no reminder section.
  const text = config.enabled ? buildSectionText(config, options) : ''
  const reminder = config.enabled && config.reminder ? buildReminderText(config, options) : ''
  const chars = text.length
  const reminderChars = reminder.length
  // Rough mixed CJK/ASCII estimate: ~2.5 characters per token.
  const approxTokens = Math.ceil((chars + reminderChars) / 2.5)
  return { text, reminder, chars, reminderChars, approxTokens }
}

const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g
const LATIN_PATTERN = /[A-Za-z]/g

/**
 * Guess the wording language of one message.
 *
 * Chinese needs at least two CJK characters and a meaningful share of the
 * message (this tolerates code, file paths and identifiers); English needs a run
 * of Latin letters and no CJK at all. Anything shorter or genuinely mixed stays
 * `undefined`, and `resolveLanguage` then keeps the caller's default.
 *
 * @param text - plain message text.
 * @returns `'zh'`, `'en'`, or `undefined` when undecidable.
 */
export function detectLanguage(text) {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const cjk = (text.match(CJK_PATTERN) ?? []).length
  const latin = (text.match(LATIN_PATTERN) ?? []).length
  if (cjk >= 2 && cjk / (cjk + latin) >= 0.2) return 'zh'
  if (latin >= 8 && cjk === 0) return 'en'
  return undefined
}

/**
 * Read the visible text out of one user message payload.
 *
 * Accepts a bare string, a `{ text }` wrapper, a `{ content: 'string' }`
 * payload, or the usual block array (`[{ type: 'text', text }]`); tool-result
 * blocks are ignored on purpose.
 *
 * @param message - user message payload from a session event.
 * @returns the trimmed text, or `''` when there is nothing to inspect.
 */
export function analyzeUserMessage(message) {
  if (typeof message === 'string') return stripSystemReminders(message).trim()
  if (message === null || typeof message !== 'object') return ''
  if (isRuntimeContextMessage(message)) return ''
  if (typeof message.text === 'string') return stripSystemReminders(message.text).trim()
  if (typeof message.content === 'string') return stripSystemReminders(message.content).trim()
  const content = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return stripSystemReminders(parts.join('\n')).trim()
}

/** Matches the `<system-reminder>…</system-reminder>` envelope the host wraps around runtime context. */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi

/**
 * Remove host-injected `<system-reminder>` blocks from a user message body.
 *
 * The host materialises runtime context as a durable user message whose text is
 * entirely inside such an envelope (English, and describing the session rather
 * than speaking to the agent). Language detection must not read it, or a short
 * human line like "ok" is followed by an English prompt for the whole turn.
 */
export function stripSystemReminders(text) {
  if (typeof text !== 'string') return ''
  return text.replace(SYSTEM_REMINDER_RE, '')
}

/** Whether one user message is the host's runtime-context snapshot, not a human line. */
export function isRuntimeContextMessage(message) {
  if (message === null || typeof message !== 'object') return false
  const source = message.source
  if (source !== null && typeof source === 'object' && source.kind === 'runtime-context') return true
  return false
}

// A relay to a child can be its task. Its reply and the host's settlement
// notice, on the other hand, are not instructions typed by the parent user.
function isAutomaticInput(message, session) {
  const kind = message?.source?.kind
  return kind === 'runtime-context' || kind === 'subagent-settled' ||
    (kind === 'agent-message' && !isSubagentContext({ session }))
}

/**
 * The wording language for one request.
 *
 * Resolution order: an explicit `zh`/`en` config wins; `auto` follows the
 * language detected on the current session's user messages; anything else falls
 * back to Chinese, which keeps older installs unchanged.
 *
 * @param config - resolved config.
 * @param sessionLanguage - `'zh' | 'en' | undefined` from the tracker.
 */
export function resolveLanguage(config, sessionLanguage) {
  const configured = typeof config?.language === 'string' ? config.language.trim().toLowerCase() : ''
  if (/^en\b/.test(configured)) return 'en'
  if (/^zh\b/.test(configured)) return 'zh'
  if (sessionLanguage === 'en' || sessionLanguage === 'zh') return sessionLanguage
  return 'zh'
}

/**
 * Turn a loader-passed config into a plain object.
 *
 * The host resolves a declared `Config` schema into *volatile references*: every
 * field marked `.volatile()` becomes a frozen `{ get() }` box so the loader can
 * swap its value in place when the settings page saves. All other fields arrive
 * as plain values.
 *
 * @param config - the object the loader passed to `apply` (may be undefined).
 * @returns a fresh plain object with every reference unwrapped.
 */
export function plainValues(config) {
  return readValues(config, false)
}

// In a live fiber a failed read is not the same as unsetting that field:
// the latter would silently re-enable a disabled plugin or a skipped child.
function readValues(config, strict) {
  if (config === undefined || config === null) return {}
  if (typeof config !== 'object' || Array.isArray(config)) return {}
  const out = {}
  for (const key of Object.keys(config)) {
    try {
      const value = config[key]
      out[key] = typeof value?.get === 'function' ? value.get() : value
    } catch {
      if (strict) throw new Error(`Cannot read config.${key}`)
      out[key] = undefined
    }
  }
  return out
}

/** Preserve the public shape: any visible text, regardless of order or quality. */
export function analyzeAssistantMessage(message) {
  const { hasText, toolCalls } = inspectStep(message)
  return { hasText, toolCalls }
}

function tracksEvent(event) {
  return event?.type === 'turn/start' || event?.type === 'assistant/message' || event?.type === 'system/message' ||
    event?.type === 'assistant/attempt' || event?.type === 'user/message' ||
    (event?.type === 'agent/pre-step' && Number.isInteger(event.data?.turn)) ||
    event?.data?.message?.role === 'user'
}

// A section callback can run for a preview or a rejected step. Only a named,
// committed section from this turn confirms which reminder was admitted.
// Never read other sections, notification blocks or the full session log.
function observeAdmission(state, data, policy) {
  if (!state || state.admittedLevel === 3 || state.followUpSteps !== FOLLOW_UP_GAP ||
      !policy?.enabled || !policy.reminder || !policy.enforce || data?.turn !== state.turn ||
      !Number.isSafeInteger(data.step) || data.step <= state.lastStep) return
  const message = data.message
  const source = message?.source
  if (message?.role !== 'system' || source?.kind !== 'system-prompt' || !Array.isArray(source.sections)) return
  const section = source.sections.find(item => item?.name === REMINDER_SECTION_NAME)
  if (!section) return
  const index = section.contentIndex
  if (section.state !== 'active' || !Number.isSafeInteger(index) || index < 0 || !Array.isArray(message.content)) return
  const block = message.content[index]
  if (block?.type !== 'text' || typeof block.text !== 'string') return
  const text = block.text.trim()
  if (text === renderReminder(policy, state.language, 2).trim()) state.admittedLevel = 2
  else if (state.renewalSteps === FOLLOW_UP_GAP && text === renderReminder(policy, state.language, 3).trim()) {
    state.admittedLevel = 3
  }
}

// DSH prepares the next adapter *after* assembly. Only opt in with evidence
// from the previous request and the same selection. Missing data (including
// older hosts) is not evidence of history-preserving updates.
function sameIncrementalRoute(session, context) {
  try {
    const selection = context?.modelSelection
    if (typeof selection?.provider !== 'string' || !selection.provider.trim() ||
        typeof selection.model !== 'string' || !selection.model.trim()) return false
    const prior = session?.requestContext?.()
    return prior?.systemPromptUpdate === 'in-history' && prior.provider === selection.provider && prior.model === selection.model
  } catch {
    return false
  }
}

/**
 * Per-session narration state machine behind the dynamic reminder.
 *
 * It is fed from `session/event` (turn/start resets, every assistant message
 * updates the silent-step counter) and read lazily from the reminder section's
 * text function, which receives the prompt-assembly context carrying
 * `context.agent.session`. Nothing is written to the session and no message is
 * fabricated: the only effect is one extra line in the *next* system prompt.
 */
export function createNarrationTracker() {
  const states = new Map()

  /** A stable key for a session object, its id, or undefined. */
  function keyOf(session) {
    if (typeof session === 'string' && session !== '') return session
    if (session !== null && typeof session === 'object' && typeof session.id === 'string' && session.id !== '') {
      return session.id
    }
    return undefined
  }

  function freshState(turn = 0, language) {
    return {
      turn,
      silentSteps: 0,
      maxSilent: 0,
      followUpSteps: 0,
      admittedLevel: 0,
      renewalSteps: null,
      toolSteps: 0,
      toolCalls: 0,
      narratedSteps: 0,
      opened: false,
      hasReply: false,
      lastStep: 0,
      attempts: 0,
      interruptions: 0,
      language,
      // `language: auto` follows the first user message of a turn and keeps that
      // choice for the rest of the turn, so a mixed-language conversation cannot
      // rewrite the system prompt on every request.
      languageLatched: false,
    }
  }

  function lookup(key) {
    const state = states.get(key)
    if (state) {
      states.delete(key)
      states.set(key, state)
    }
    return state
  }

  function stateFor(key) {
    const existing = lookup(key)
    if (existing) return existing
    const state = freshState()
    states.set(key, state)
    // Bound the memory: a long-lived host may see many sessions. Dropping the
    // least recently used state costs at most one mis-counted escalation later.
    while (states.size > MAX_TRACKED_SESSIONS) {
      const oldest = states.keys().next().value
      if (oldest === undefined) break
      states.delete(oldest)
    }
    return state
  }

  return {
    keyOf,

    /**
     * Feed one `session/event` pair: `(session, event)`.
     * Unknown event types and session-less events are ignored.
     */
    observe(session, event, policy) {
      const key = keyOf(session)
      if (key === undefined || !tracksEvent(event)) return undefined
      if (policy?.subagents === 'skip' && isSubagentContext({ session })) return undefined
      if (event.type === 'system/message') {
        observeAdmission(states.get(key), event.data, policy)
        return
      }
      const message = event.data?.message
      const userInput = event.type === 'user/message' || message?.role === 'user'
      if (userInput && (isAutomaticInput(event.data, session) || isAutomaticInput(message, session))) return undefined
      const state = stateFor(key)

      const turn = event.data?.turn
      if (Number.isInteger(turn) && turn < state.turn) return state
      if (event.type === 'turn/start' || event.type === 'agent/pre-step') {
        if (Number.isInteger(turn) && state.turn === turn) return state
        // A short follow-up such as "ok" inherits only the previous language,
        // never its reminder or opening status, even after cancellation.
        Object.assign(state, freshState(Number.isInteger(turn) ? turn : state.turn + 1, state.language))
        return state
      }

      // A hot-loaded or evicted tracker may first see a committed step, not
      // turn/start. Adopt its turn before deduplication so the next pre-step
      // doesn't wipe this step or compare it to the previous turn's index.
      if ((event.type === 'assistant/message' || event.type === 'assistant/attempt') &&
          Number.isSafeInteger(turn) && turn > state.turn) {
        Object.assign(state, freshState(turn, state.language))
      }

      // `language: auto` follows the user's own messages. The canonical event
      // name is `user/message`; events whose message carries `role: 'user'` are
      // accepted too so a host-version difference cannot switch the feature off.
      if (userInput) {
        if (state.languageLatched) return state
        const detected = detectLanguage(analyzeUserMessage(message ?? event.data))
        if (detected !== undefined) {
          state.language = detected
          state.languageLatched = true
        }
        return state
      }

      // Failed attempts have no committed output. Never inspect their streams
      // or advance lastStep: a later retry can commit at the same position.
      if (event.type === 'assistant/attempt') {
        state.attempts++
        return state
      }
      if (event.type !== 'assistant/message') return state
      if (event.data?.interrupted) {
        state.interruptions++
        return state
      }
      if (Number.isInteger(event.data?.step) && event.data.step > 0 && event.data.step <= state.lastStep) return state
      if (Number.isFinite(event.data?.step)) state.lastStep = event.data.step
      // A paused step is a boundary, not a silent batch. Keep the replay
      // cursor and any delivered reminders, but don't inspect its content.
      if (policy?.enabled === false) {
        state.renewalSteps = null
        return state
      }
      const { hasNote, narrated, toolCalls } = inspectStep(message)
      // A substantive note interrupts the follow-up countdown. Once delivered,
      // keep that level until the next turn instead of toggling after each note.
      // Even a late note is visible. It can't repair a missed opening, but
      // the user no longer needs the follow-up to request the same update.
      if (narrated && state.followUpSteps < FOLLOW_UP_GAP) state.followUpSteps = 0
      if (state.admittedLevel === 2) {
        // A new streak requires an actual note with tools. An answer on its
        // own, a disabled policy or an expired opportunity cannot arm it.
        if (!toolCalls || !policy?.enabled || !policy.reminder || !policy.enforce || state.maxSilent < policy.escalateAfter) {
          state.renewalSteps = null
        } else if (narrated) {
          state.renewalSteps = 0
        } else if (state.renewalSteps !== null) {
          // A missed opening no longer makes short work eligible after
          // recovery. Parallel calls cross the limit in a single batch.
          if (state.renewalSteps === FOLLOW_UP_GAP) state.renewalSteps = null
          else if (noteDue(policy, state.toolCalls + toolCalls, false)) state.renewalSteps++
          else state.renewalSteps = 0
        }
      }
      if (toolCalls > 0) {
        if (state.toolSteps === 0) state.opened = hasNote
        state.toolSteps += 1
        state.toolCalls += toolCalls
        if (hasNote) {
          // A narrated tool step clears the streak: the model just spoke.
          state.silentSteps = 0
          state.narratedSteps += 1
        } else {
          state.silentSteps += 1
          // Check here, not at the next assembly: a later narrated batch must
          // not retroactively make an earlier, allowed silence a violation.
          if (!policy || noteDue(policy, state.toolCalls, !state.hasReply && state.narratedSteps === 0)) {
            if (!narrated && policy?.enforce && policy.reminder && state.maxSilent >= policy.escalateAfter &&
                state.followUpSteps < FOLLOW_UP_GAP) state.followUpSteps++
            state.maxSilent = Math.max(state.maxSilent, state.silentSteps)
          }
        }
      } else if (hasNote) {
        // Steering may continue a turn after a standalone reply. Break the
        // streak, but don't score that reply as a narrated tool batch.
        state.silentSteps = 0
        state.hasReply = true
      }
      return state
    },

    /** Silent tool steps in the current turn, or 0 for an unknown session. */
    silentSteps(session) {
      return lookup(keyOf(session))?.silentSteps ?? 0
    },

    /**
     * High-water mark at eligible silent steps. Latched for this turn only.
     */
    escalationSteps(session) {
      return lookup(keyOf(session))?.maxSilent ?? 0
    },

    followUpDue(session) {
      return lookup(keyOf(session))?.followUpSteps === FOLLOW_UP_GAP
    },

    renewalDue(session, context) {
      const state = lookup(keyOf(session))
      return state?.admittedLevel === 3 || (state?.admittedLevel === 2 && state.renewalSteps === FOLLOW_UP_GAP &&
        sameIncrementalRoute(session, context))
    },

    /**
     * Wording language for the current turn, or `undefined` before detection.
     *
     * The value is latched on the first decidable user message of a turn, so a
     * session that mixes Chinese and English cannot flip the system prompt (and
     * invalidate the model-side prompt cache) between two requests of one turn.
     */
    language(session) {
      return lookup(keyOf(session))?.language
    },

    /** State snapshot (tests / diagnostics). */
    state(session) {
      const key = keyOf(session)
      return key === undefined ? undefined : { ...(lookup(key) ?? freshState()) }
    },
  }
}

/** Plugin name used by Cordis when the row omits one. */
export const name = 'interim-narration'

/** Host services this plugin needs. */
export const inject = ['systemPrompt']

/** Rotate the debug log once it grows past this many bytes. */
export const MAX_LOG_BYTES = 64 * 1024

/** Where debug lines go when no explicit `logFile` is configured. */
export function defaultLogFile() {
  const home = process.env.DSH_HOME ?? os.homedir()
  const base = home === os.homedir() ? path.join(home, '.dsh') : home
  return path.join(base, 'dsh-interim-narration.log')
}

/** Append one line to the debug log, rotating it when it gets large. */
export function appendLog(file, message) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fs.statSync(file).size > MAX_LOG_BYTES) fs.truncateSync(file, 0)
    } catch {
      // A missing file is the normal first-write case.
    }
    fs.appendFileSync(file, `${new Date().toISOString()} [pid ${process.pid}] ${message}\n`)
  } catch {
    // A bad log path must never affect the plugin itself.
  }
}

/**
 * Mount the prompt section.
 *
 * The section is always registered — even when `enabled` is false — because the
 * prompt registry renders its body lazily: `text` is a function that reads the
 * current config on every assembly. That is what makes a settings save take
 * effect on the very next reply, while `enabled: false` simply contributes an
 * empty section.
 *
 * @param ctx - Cordis context with the `systemPrompt` service.
 * @param config - loader-resolved config (volatile fields arrive as references).
 */
export function apply(ctx, config) {
  const raw = config ?? {}

  /**
   * Read the current config (unwrapping volatile references) and validate it.
   *
   * Only a changed snapshot needs full validation. A malformed value
   * (a hand-edited patch, a field a future version no longer accepts) must not
   * break the conversation: after the first good resolution, later failures
   * fall back to it and log once, so the turn still gets a prompt.
   */
  let lastGood = null
  let lastRaw
  const rendered = new Map()
  function cached(key, build) {
    if (!rendered.has(key)) rendered.set(key, build())
    return rendered.get(key)
  }
  let lastConfigError = ''
  const settings = () => {
    try {
      const values = readValues(raw, true)
      const keys = Object.keys(values)
      if (lastRaw && keys.length === Object.keys(lastRaw).length && keys.every(k => Object.hasOwn(lastRaw, k) && Object.is(values[k], lastRaw[k]))) {
        lastConfigError = ''
        return lastGood
      }
      const resolved = resolveConfig(values)
      lastRaw = values
      rendered.clear()
      lastGood = resolved
      lastConfigError = ''
      return resolved
    } catch (error) {
      // A broken first snapshot must not break DSH startup or enable features
      // by default. Retry on the next read; do not cache the broken snapshot.
      if (lastGood === null) lastGood = resolveConfig({ enabled: false })
      const message = error instanceof Error ? error.message : String(error)
      if (message !== lastConfigError) {
        lastConfigError = message
        if (lastGood.debug) {
          appendLog(
            lastGood.logFile.trim() !== '' ? lastGood.logFile.trim() : defaultLogFile(),
            `${new Date().toISOString()} config-invalid ${message}; using the last valid config`,
          )
        }
      }
      return lastGood
    }
  }

  /** Debug-only logger; also leaves evidence that the section is mounted. */
  const log = (message) => {
    const current = settings()
    if (!current.debug) return
    const file = current.logFile.trim() !== '' ? current.logFile.trim() : defaultLogFile()
    appendLog(file, message)
  }

  // Keep the sections mounted even when the initial volatile read failed.
  const mounted = settings()

  // The dynamic reminder needs a little per-session memory: which steps called a
  // tool without any visible narration. It is fed from the session event stream
  // and read from the reminder's lazy text function (see below).
  const tracker = createNarrationTracker()

  /** The session object for a prompt-assembly context, if the host passed one. */
  const sessionOf = (context) => context?.session ?? context?.agent?.session

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: mounted.order,
        interpolate: false,
        text: (context) => {
          const current = settings()
          if (!current.enabled) return ''
          if (current.subagents === 'skip' && isSubagentContext(context)) return ''
          const language = resolveLanguage(current, tracker.language(sessionOf(context)))
          return cached(`main:${language}`, () => buildSectionText(current, { language }))
        },
      }),
    'interim-narration.section()',
  )

  // A second, much shorter section near the end of the system prompt. Long
  // turns drift towards silent tool chains; this reminder is the last rule the
  // model reads before it starts working. When a step was silent, the reminder
  // escalates for the next request — the mechanism-level safety net.
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: REMINDER_SECTION_NAME,
        order: DEFAULT_REMINDER_ORDER,
        interpolate: false,
        text: (context) => {
          const current = settings()
          if (!current.enabled || !current.reminder) return ''
          if (current.subagents === 'skip' && isSubagentContext(context)) return ''
          const session = sessionOf(context)
          const language = resolveLanguage(current, tracker.language(session))
          const silentSteps = current.enforce ? tracker.escalationSteps(session) : 0
          const level = silentSteps < current.escalateAfter ? 0 : !tracker.followUpDue(session) ? 1
            : tracker.renewalDue(session, context) ? 3 : 2
          if (current.debug && level) {
            log(
              `reminder-escalated silentSteps=${silentSteps} escalateAfter=${current.escalateAfter} ` +
                `lang=${current.language} sessionLang=${language ?? 'auto'} ` +
                `session=${tracker.keyOf(session) ?? 'unknown'}`,
            )
          }
          return cached(`reminder:${language}:${level}`, () => renderReminder(current, language, level))
        },
      }),
    'interim-narration.reminder()',
  )

  // This optional, fiber-owned projection never modifies prompts or messages.
  // An older host without projection support keeps the full narration feature.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], async scope => {
      await scope.sessionProjections.register(progressProjection)
    })
  }

  // Local ui-chat patch switch: the settings page reads the status and asks the
  // host to apply or revert the byte-level patch. `webServer` is optional, so a
  // host without it simply gets no route and the page hides the control.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'exact',
            path: FOLD_PATCH_ROUTE,
            auth: 'required',
            handler: (req, res) =>
              foldPatchHandler(req, res, () => settings().foldPatchAsar),
          }),
        'interim-narration.fold-patch()',
      )
      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'exact',
            path: META_ROUTE,
            auth: 'required',
            handler: metaHandler,
          }),
        'interim-narration.meta()',
      )
    })
  }

  // Session events drive the tracker. `session/event` is broadcast on the shared
  // event registry as `(session, event)`; a plugin that cannot see it simply
  // keeps the static reminder (silentSteps stays 0), so this stays optional.
  if (typeof ctx.on === 'function') {
    // Only repair a missed turn boundary (e.g. after live reload). The host
    // assembles before this waterfall; never replace its messages or decision.
    ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision?.kind === 'enter' && !payload?.signal?.aborted) {
        tracker.observe(payload?.agent?.session ?? payload?.agent?.id, { type: 'agent/pre-step', data: { turn: payload?.turn } }, settings())
      }
      return decision
    }), 'interim-narration.pre-step')
    ctx.effect(
      () =>
        ctx.on('session/event', (session, event) => {
          if (!tracksEvent(event)) return
          const policy = settings()
          const state = tracker.observe(session, event, policy)
          if (state && (event.type === 'assistant/attempt' || event.data?.interrupted) && policy.debug) {
            log(`turn=${state.turn} attempts=${state.attempts} interruptions=${state.interruptions}`)
          }
        }),
      'interim-narration.session-tracking',
    )
  }

  // Debug trail for live settings edits. The loader emits this after it has
  // swapped the volatile references in place.
  if (typeof ctx.on === 'function') {
    ctx.effect(
      () =>
        ctx.on('loader/volatile-update', (paths) => {
          const current = settings()
          if (!current.debug) return
          log(
            `volatile-update paths=${JSON.stringify(paths ?? [])} ` +
              `enabled=${current.enabled} style=${current.style} language=${current.language} ` +
              `sectionChars=${buildSectionText(current).length}`,
          )
        }),
      'interim-narration.volatile-log',
    )
  }

  if (!mounted.debug) return
  const text = buildSectionText(mounted)
  const reminderText = buildReminderText(mounted)
  log(
    `mounted order=${mounted.order} style=${mounted.style} maxSentences=${mounted.maxSentences} ` +
      `minToolCalls=${mounted.minToolCalls} enabled=${mounted.enabled} ` +
      `reminder=${mounted.reminder} enforce=${mounted.enforce} escalateAfter=${mounted.escalateAfter} ` +
      `subagents=${mounted.subagents} ` +
      `sectionChars=${text.length} reminderChars=${reminderText.length}`,
  )
  appendLog(logTarget(mounted), `--- section text ---\n${text}\n--- end ---`)
  appendLog(logTarget(mounted), `--- reminder text ---\n${reminderText}\n--- end ---`)
}

/** Cache passive reads; concurrent manual checks share one network request. */
let metaCache = { at: 0, latest: null, error: null }
let pendingLookup

/** Ask the npm registry for the published version (best effort, short timeout). */
export async function readLatestVersion(force = false) {
  const now = Date.now()
  if (pendingLookup) return pendingLookup
  const age = now - metaCache.at
  if (!force && metaCache.at !== 0 && age >= 0 && age < 10 * 60 * 1000) return metaCache
  pendingLookup = queryRegistry(now)
  try {
    metaCache = await pendingLookup
    return metaCache
  } finally {
    pendingLookup = undefined
  }
}

// Keep `error` readable for older clients. Never send exception text, proxy
// responses or a JSON parser's excerpt of an untrusted body to the page.
const registryErrors = {
  timeout: 'npm registry request timed out',
  network: 'Could not reach the npm registry',
  service: 'npm registry returned an unsuccessful response',
  limited: 'npm registry rate limit reached',
  invalid: 'Invalid npm package metadata',
}

// Mirror the browser bundle's parseVersion. Numeric prerelease identifiers
// cannot have leading zeros; build metadata can. Validate both sources.
function validPackageVersion(value) {
  if (typeof value !== 'string' || value.length > 256) return false
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
  return Boolean(match) && !match[4]?.split('.').some(id => /^0\d+$/.test(id))
}

async function queryRegistry(now) {
  const fail = errorCode => ({ at: now, latest: null, errorCode, error: registryErrors[errorCode] })
  try {
    const response = await fetch('https://registry.npmjs.org/dsh-interim-narration/latest', {
      signal: AbortSignal.timeout(5000), redirect: 'error',
    })
    if (!response.ok) return fail(response.status === 429 ? 'limited' : 'service')
    const data = await response.json()
    if (data?.name !== PLUGIN || !validPackageVersion(data.version)) return fail('invalid')
    return { at: now, latest: data.version, error: null }
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return fail('timeout')
    return fail(error?.name === 'SyntaxError' ? 'invalid' : 'network')
  }
}

// An in-place upgrade can leave both the UI and Host running the same old
// version. Read only this module's own manifest, never a profile or a path
// from the request. JSON imports would return the copy cached at startup.
async function packageFileVersion() {
  let file
  try {
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants
    file = await fs.promises.open(new URL('../package.json', import.meta.url),
      O_RDONLY | (O_NONBLOCK ?? 0) | (O_NOFOLLOW ?? 0))
    const stat = await file.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > 64 * 1024) return null
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== stat.size) return null
    const pkg = JSON.parse(bytes.toString('utf8', 0, bytesRead))
    return pkg?.name === PLUGIN && validPackageVersion(pkg.version) ? pkg.version : null
  } catch {
    // Missing, unreadable or mid-replacement is not evidence of a mismatch.
    return null
  } finally {
    if (file) await file.close().catch(() => {})
  }
}

/** GET /dsh-interim-narration/meta — compare versions without installing anything. */
export async function metaHandler(req, res) {
  if (res.destroyed || res.writableEnded) return
  const send = (code, payload) => {
    const body = Buffer.from(JSON.stringify(payload))
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': body.length,
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(405, { ok: false, error: 'method not allowed' })
    return
  }
  let params
  try {
    params = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
  } catch {
    send(400, { ok: false, error: 'invalid request URL' })
    return
  }
  // A stale page already has its answer, even when npm is down or another
  // window is waiting for it. Older clients omit this local-only hint.
  if (params.has('clientVersion') && params.get('clientVersion') !== VERSION) {
    send(200, { ok: true, version: VERSION, latest: null, error: null, checkedAt: null })
    return
  }
  const refresh = params.get('refresh') === '1'
  // Legacy clients need an npm result when the two loaded versions agree.
  if (refresh && params.get('clientVersion') === VERSION && params.get('checkFiles') === '1') {
    const fileVersion = await packageFileVersion()
    if (res.destroyed || res.writableEnded) return
    if (fileVersion && fileVersion !== VERSION) {
      send(200, { ok: true, version: VERSION, fileVersion, latest: null, error: null, checkedAt: null })
      return
    }
  }
  const npm = await readLatestVersion(refresh)
  if (res.destroyed || res.writableEnded) return
  send(200, {
    ok: true,
    version: VERSION,
    latest: npm.latest,
    error: npm.error,
    ...(npm.errorCode ? { errorCode: npm.errorCode } : {}),
    checkedAt: npm.at === 0 ? null : new Date(npm.at).toISOString(),
  })
}

/** Resolve the configured (or default) log file for the given settings. */
function logTarget(current) {
  return current.logFile.trim() !== '' ? current.logFile.trim() : defaultLogFile()
}
