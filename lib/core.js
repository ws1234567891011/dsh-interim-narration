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

/** Default minimum number of tool calls in a batch worth a separate note. */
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

/** Installed plugin version. Kept in lockstep with package.json by a test. */
export const VERSION = '1.3.0'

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

/** Build the Chinese (default) instruction text. */
export function zhText(opts) {
  const max = opts.maxSentences
  const min = opts.minToolCalls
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
  const openingLine = opts.announcePlan
    ? '- 收到新消息后、调用任何工具之前，先用 1–2 句正文开场：你怎么理解这条消息、你准备怎么做、第一步是什么。'
    : ''
  const openingHint = opts.announcePlan
    ? '- 开场段落要给出判断和计划（做什么、为什么这么做、先做哪一步），不要只复述用户的话。'
    : ''
  // The opening is the one part the user asked to see on every turn, so a
  // simple task may drop the middle notes but not the opening.
  const simpleTaskLine = opts.announcePlan
    ? `- 简单任务（不超过 ${min} 次工具调用）可以省略中间叙述，但开场仍要保留。`
    : `- 简单任务（不超过 ${min} 次工具调用）可以直接给最终回答，不必叙述。`

  return `## 过程叙述（边做边说）

用户只能看到零散的工具行（「读取了文件」「运行了命令」），看不到你的工作状态和判断。请在过程里主动说明，让用户随时跟得上：

### 什么时候说
${openingLine ? `${openingLine}\n` : ''}- 每批工具调用结束后、开始下一批之前，写一段普通正文（1–${max} 句）。
- 硬性要求：只要这一轮调用了工具，就必须至少写一段过程叙述正文；不允许「工具调用 → 工具调用」全程静默。开场段和批次间的段落都算。
- 一批里只有一两次轻量调用（例如读一个文件）时，可以并入下一段，不必每步都说。
- 执行耗时较长的命令、等待长时间任务、或准备批量修改之前，先说一句要做什么。
${simpleTaskLine}

### 说什么
${openingHint ? `${openingHint}\n` : ''}- 刚完成什么、得出什么结论（关键数字、文件名、判定）；接下来做什么、为什么这样做。
- 只写新增信息；不要复述计划、不要复读工具输出、不要重复上一段说过的内容。
- 不要把思考内容复述到正文：推理里已经想过的内容，正文只给结论和判断，不要整段重述。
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
  const max = opts.maxSentences
  const min = opts.minToolCalls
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
  const openingLine = opts.announcePlan
    ? '- Right after the new message, before calling any tool, open with 1–2 sentences: how you understand the message, what you are going to do, and the first step.'
    : ''
  const openingHint = opts.announcePlan
    ? '- The opening note should carry your judgment and plan (what, why, which step first), not a restatement of the user message.'
    : ''
  // The opening survives the simple-task shortcut: it is what the user asked to
  // see on every turn.
  const simpleTaskLine = opts.announcePlan
    ? `- Simple tasks (${min} tool calls or fewer) may skip the middle notes, but keep the opening.`
    : `- Simple tasks (${min} tool calls or fewer) may go straight to the final answer without narration.`

  return `## Interim narration (narrate while you work)

The user only sees scattered tool rows ("read a file", "ran a command"), not your working state or judgment. Narrate in ordinary reply text so the user can follow:

### When to narrate
${openingLine ? `${openingLine}\n` : ''}- After each batch of tool calls and before the next one, write 1–${max} sentences of plain assistant text.
- Hard requirement: if this turn calls any tool, it must contain at least one paragraph of narration; never chain tool calls in complete silence. The opening note and the notes between batches both count.
- If a batch only makes one or two light calls (for example reading a single file), fold them into the next note instead of narrating every step.
- Before a long-running command, a long wait, or a batch edit, say what you are about to do.
${simpleTaskLine}

### What to say
${openingHint ? `${openingHint}\n` : ''}- What you just finished and concluded (key numbers, file names, verdicts); what comes next and why.
- Only new information: do not restate the plan, re-read tool output, or repeat the previous note.
- Do not restate your reasoning in the reply text: give the conclusion and judgment only.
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
  const max = opts.maxSentences
  const min = opts.minToolCalls
  const styleLine =
    opts.style === 'concise'
      ? '- 更简：只讲结论和下一步。'
      : opts.style === 'verbose'
        ? '- 更详：补关键依据、数字和风险判断。'
        : '- 先结论，再必要依据。'
  const blockerLine = opts.reportBlockers ? '- 失败或改变计划：先说事实和影响，再说怎么调整。' : ''
  const steeringLine = opts.ackSteering ? '- 用户插话：先一句话回应，再继续原工作。' : ''
  const openingLine = opts.announcePlan
    ? '- 调用任何工具之前，先用 1–2 句正文开场：你怎么理解消息、准备怎么做、第一步是什么。'
    : '- 调用任何工具之前，先写一句正文说明你准备做什么。'
  const simpleTaskLine = opts.announcePlan
    ? `- 简单任务（不超过 ${min} 次工具调用）可省略中间叙述，但开场保留。`
    : `- 简单任务（不超过 ${min} 次工具调用）可直接给最终回答。`

  return `## 过程叙述（边做边说）

用户看不到你的工作状态，只能看到零散的工具行。请在过程里主动说明：

${openingLine}
- 每批工具调用后、下一批前，写 1–${max} 句正文：刚完成什么、得出什么结论、下一步做什么。
- 硬性要求：只要这一轮调用了工具，就必须至少写一段过程叙述；不允许「工具调用 → 工具调用」全程静默。
${simpleTaskLine}
${styleLine}
${blockerLine}
${steeringLine}
- 只写新增信息、避免空话；用普通段落，不写进思考内容；不要复述思考内容，最终回答不再重复过程。
`.replace(/\n{3,}/g, '\n\n')
}

/** Compact English contract: the same rules with less prose. */
export function enCompact(opts) {
  const max = opts.maxSentences
  const min = opts.minToolCalls
  const styleLine =
    opts.style === 'concise'
      ? '- Be brief: conclusion and next step.'
      : opts.style === 'verbose'
        ? '- Be thorough: key evidence, numbers, risk judgment.'
        : '- Conclusion first, then only the needed evidence.'
  const blockerLine = opts.reportBlockers ? '- Failures or plan changes: state the fact and impact first, then how you adapt.' : ''
  const steeringLine = opts.ackSteering ? '- User interjects: answer in one sentence, then continue.' : ''
  const openingLine = opts.announcePlan
    ? '- Before any tool call, open with 1–2 sentences: how you read the message, what you will do, and the first step.'
    : '- Before any tool call, write one sentence about what you are about to do.'
  const simpleTaskLine = opts.announcePlan
    ? `- Simple tasks (${min} tool calls or fewer) may skip the middle notes but keep the opening.`
    : `- Simple tasks (${min} tool calls or fewer) may go straight to the final answer.`

  return `## Interim narration (narrate while you work)

The user only sees scattered tool rows, not your working state. Say what you are doing in ordinary reply text:

${openingLine}
- After each tool batch and before the next one, write 1–${max} sentences: what just finished, what you concluded, what comes next.
- Hard requirement: if this turn calls any tool, it must contain at least one paragraph of narration; never chain tool calls in complete silence.
${simpleTaskLine}
${styleLine}
${blockerLine}
${steeringLine}
- Only new information; no filler; plain paragraphs, never inside reasoning; do not restate reasoning, and the final answer does not repeat the narration.
`.replace(/\n{3,}/g, '\n\n')
}

/** Short Chinese reminder registered near the end of the system prompt. */
export function zhReminder(opts) {
  const opening = opts.announcePlan
    ? '调用第一个工具之前，先用 1–2 句正文说明：你怎么理解这条消息、准备怎么做、第一步是什么。'
    : '调用第一个工具之前，先写一句正文说明你准备做什么。'
  return `## 过程叙述提醒

${opening}之后每批工具调用之间，用 1–2 句正文说明刚完成什么、接下来做什么。这些正文写在正常回复里，用户会直接看到；不要整轮只调工具、不说话。
`
}

/** Short English reminder registered near the end of the system prompt. */
export function enReminder(opts) {
  const opening = opts.announcePlan
    ? 'Before the first tool call, open with 1–2 sentences: how you read the message, what you will do, and the first step.'
    : 'Before the first tool call, open with one sentence about what you are about to do.'
  return `## Narration reminder

${opening} Between tool-call batches, add 1–2 sentences about what just finished and what comes next. Write them as ordinary reply text — the user sees them directly; never run a whole turn of tool calls in silence.
`
}

/**
 * Extra Chinese line appended to the reminder after silent tool steps.
 *
 * One fixed wording keeps the system prompt stable: the escalation is latched
 * for the whole silent streak instead of being rewritten on every step.
 */
export function zhEscalation() {
  return '- 注意：最近一轮出现过「没有写过程叙述就调用工具」。之后每次调用工具之前，先用 1–2 句正文说明你刚做了什么、接下来做什么；用户看不到你的思考，只能靠这些正文。'
}

/** Extra English line appended to the reminder after silent tool steps. */
export function enEscalation() {
  return '- Note: a recent turn called a tool without any narration. Before each further tool call, write 1–2 sentences about what you just did and what comes next; the user cannot see your reasoning otherwise.'
}

/**
 * The exact reminder text for the resolved config.
 *
 * @param config - resolved config.
 * @param options - `{ silentSteps }` from the session tracker; when
 *   `enforce` is on and the count reaches `escalateAfter`, one escalation line
 *   is appended. The static call (no options) returns the base reminder.
 */
export function buildReminderText(config, options = {}) {
  const useEnglish = resolveLanguage(config, options.language) === 'en'
  const opts = { announcePlan: config.announcePlan }
  const base = useEnglish ? enReminder(opts) : zhReminder(opts)
  const silentSteps = Number.isFinite(options.silentSteps) ? options.silentSteps : 0
  if (!config.enforce || silentSteps < config.escalateAfter) return base
  const escalation = useEnglish ? enEscalation() : zhEscalation()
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
  if (config === undefined || config === null) return {}
  if (typeof config !== 'object' || Array.isArray(config)) return {}
  const out = {}
  for (const key of Object.keys(config)) {
    const value = config[key]
    out[key] =
      value !== null && typeof value === 'object' && typeof value.get === 'function'
        ? (() => {
            try {
              return value.get()
            } catch {
              // A reference that cannot be read behaves like an unset field.
              return undefined
            }
          })()
        : value
  }
  return out
}

/**
 * Read the narration-relevant facts out of one assistant message.
 *
 * A step "narrated" when it contains at least one non-empty plain text block.
 * Reasoning blocks do not count: they are the internal chain of thought, not the
 * visible progress note the plugin is asking for. Tool-call blocks are counted so
 * the caller can tell a silent tool step (tool calls, no text) from a final
 * answer (text, no tool calls).
 *
 * @param message - `assistant/message` payload (`{ content: blocks[] }`).
 */
export function analyzeAssistantMessage(message) {
  const content = message !== null && typeof message === 'object' && Array.isArray(message.content) ? message.content : []
  let hasText = false
  let toolCalls = 0
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'tool-call') {
      toolCalls += 1
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      hasText = true
    }
  }
  return { hasText, toolCalls }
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
  /** @type {Map<string, {turn: number, silentSteps: number, toolSteps: number, narratedSteps: number, lastStep: number}>} */
  const states = new Map()

  /** A stable key for a session object, its id, or undefined. */
  function keyOf(session) {
    if (typeof session === 'string' && session !== '') return session
    if (session !== null && typeof session === 'object' && typeof session.id === 'string' && session.id !== '') {
      return session.id
    }
    return undefined
  }

  function stateFor(key) {
    let state = states.get(key)
    if (state !== undefined) {
      // Re-insert to keep Map order as a cheap LRU (oldest insertion first).
      states.delete(key)
      states.set(key, state)
      return state
    }
    state = {
      turn: 0,
      silentSteps: 0,
      maxSilent: 0,
      toolSteps: 0,
      narratedSteps: 0,
      lastStep: 0,
      attempts: 0,
      interruptions: 0,
      language: undefined,
      // `language: auto` follows the first user message of a turn and keeps that
      // choice for the rest of the turn, so a mixed-language conversation cannot
      // rewrite the system prompt on every request.
      languageLatched: false,
    }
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
    observe(session, event) {
      const key = keyOf(session)
      if (key === undefined || event === null || typeof event !== 'object') return undefined
      const state = stateFor(key)

      const turn = event.data?.turn
      if (Number.isInteger(turn) && turn < state.turn) return state
      if (event.type === 'turn/start' || event.type === 'agent/pre-step') {
        if (Number.isInteger(turn) && state.turn === turn) return state
        if (event.type === 'agent/pre-step' && !Number.isInteger(turn)) return state
        state.turn = Number.isFinite(event.data?.turn) ? event.data.turn : state.turn + 1
        state.silentSteps = 0
        state.toolSteps = 0
        // Escalation stays latched across consecutive silent turns: the reminder
        // text then does not change between them, so the model-side prompt cache
        // stays reusable. A turn that narrated clears it exactly once.
        if (state.narratedSteps > 0) state.maxSilent = 0
        state.narratedSteps = 0
        state.lastStep = 0
        state.attempts = 0
        state.interruptions = 0
        state.languageLatched = false
        // The detected language deliberately survives the turn boundary: a
        // follow-up like "continue" has no language of its own, and dropping
        // the previous turn's answer would flip the whole prompt back to the
        // fallback. Only the latch resets, so the next message may retarget it.
        return state
      }

      // `language: auto` follows the user's own messages. The canonical event
      // name is `user/message`; events whose message carries `role: 'user'` are
      // accepted too so a host-version difference cannot switch the feature off.
      const message = event.data?.message
      if (
        event.type === 'user/message' ||
        (message !== null && typeof message === 'object' && message.role === 'user')
      ) {
        // The host appends its own runtime-context snapshots as user messages.
        // They are not something the user typed, so they neither drive the
        // language nor count as a user line.
        if (isRuntimeContextMessage(event.data) || isRuntimeContextMessage(message) || state.languageLatched) return state
        const userText = analyzeUserMessage(message ?? event.data)
        if (userText !== '') {
          const detected = detectLanguage(userText)
          // Latch the first decidable language of the turn: switching wording
          // mid-turn would invalidate the prompt cache for no user benefit.
          if (detected !== undefined && !state.languageLatched) {
            state.language = detected
            state.languageLatched = true
          }
          return state
        }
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
      const { hasText, toolCalls } = analyzeAssistantMessage(event.data?.message)
      if (Number.isFinite(event.data?.step)) state.lastStep = event.data.step
      if (toolCalls > 0) {
        state.toolSteps += 1
        if (hasText) {
          // A narrated tool step clears the streak: the model just spoke.
          state.silentSteps = 0
          state.narratedSteps += 1
        } else {
          state.silentSteps += 1
          if (state.silentSteps > state.maxSilent) state.maxSilent = state.silentSteps
        }
      } else if (hasText) {
        // A turn that ends with a narrated final answer also counts as spoken.
        state.narratedSteps += 1
      }
      return state
    },

    /** Silent tool steps in the current turn, or 0 for an unknown session. */
    silentSteps(session) {
      const key = keyOf(session)
      return key === undefined ? 0 : stateFor(key).silentSteps
    },

    /**
     * High-water mark of silent tool steps for the current escalation streak.
     *
     * It survives consecutive silent turns so the reminder text stops changing
     * while the model keeps misbehaving (that is what makes the prompt cache
     * reusable); a narrated turn resets it on the next `turn/start`.
     */
    escalationSteps(session) {
      const key = keyOf(session)
      return key === undefined ? 0 : stateFor(key).maxSilent
    },

    /**
     * Wording language for the current turn, or `undefined` before detection.
     *
     * The value is latched on the first decidable user message of a turn, so a
     * session that mixes Chinese and English cannot flip the system prompt (and
     * invalidate the model-side prompt cache) between two requests of one turn.
     */
    language(session) {
      const key = keyOf(session)
      return key === undefined ? undefined : stateFor(key).language
    },

    /** State snapshot (tests / diagnostics). */
    state(session) {
      const key = keyOf(session)
      return key === undefined ? undefined : { ...stateFor(key) }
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
      const values = plainValues(raw)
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
      if (lastGood === null) throw error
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

  // Fail fast on a malformed profile patch, with a readable message.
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
          const escalated = silentSteps >= current.escalateAfter
          if (current.debug && escalated) {
            log(
              `reminder-escalated silentSteps=${silentSteps} escalateAfter=${current.escalateAfter} ` +
                `lang=${current.language} sessionLang=${language ?? 'auto'} ` +
                `session=${tracker.keyOf(session) ?? 'unknown'}`,
            )
          }
          return cached(`reminder:${language}:${escalated}`, () => buildReminderText(current, { silentSteps, language }))
        },
      }),
    'interim-narration.reminder()',
  )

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
        tracker.observe(payload?.agent?.session ?? payload?.agent?.id, { type: 'agent/pre-step', data: { turn: payload?.turn } })
      }
      return decision
    }), 'interim-narration.pre-step')
    ctx.effect(
      () =>
        ctx.on('session/event', (session, event) => {
          const state = tracker.observe(session, event)
          if (state && (event.type === 'assistant/attempt' || event.data?.interrupted) && settings().debug) {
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

/** Last npm lookup; the settings page hits this at most once per ten minutes. */
let metaCache = { at: 0, latest: null, error: null }

/** Ask the npm registry for the published version (best effort, short timeout). */
export async function readLatestVersion(force = false) {
  const now = Date.now()
  if (!force && metaCache.at !== 0 && now - metaCache.at < 10 * 60 * 1000) return metaCache
  if (typeof fetch !== 'function') {
    return { at: now, latest: null, error: 'fetch is not available in this host' }
  }
  try {
    const response = await fetch('https://registry.npmjs.org/dsh-interim-narration/latest', {
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`)
    const data = await response.json()
    metaCache = {
      at: now,
      latest: typeof data?.version === 'string' ? data.version : null,
      error: null,
    }
  } catch (error) {
    metaCache = {
      at: now,
      latest: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  return metaCache
}

/**
 * `GET /dsh-interim-narration/meta` — installed version plus the latest npm
 * version. The page uses it for the "检查更新" row; nothing is installed here.
 */
export async function metaHandler(req, res) {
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
  let force = false
  try {
    force = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('refresh') === '1'
  } catch {
    force = false
  }
  const npm = await readLatestVersion(force)
  send(200, {
    ok: true,
    version: VERSION,
    latest: npm.latest,
    error: npm.error,
    checkedAt: npm.at === 0 ? null : new Date(npm.at).toISOString(),
  })
}

/** Resolve the configured (or default) log file for the given settings. */
function logTarget(current) {
  return current.logFile.trim() !== '' ? current.logFile.trim() : defaultLogFile()
}
