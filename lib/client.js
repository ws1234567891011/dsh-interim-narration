/**
 * dsh-interim-narration — browser half.
 *
 * Adds the plugin's settings page to the DSH Plugins page: the
 * `dsh-interim-narration` row gets a "配置" control whose page edits the
 * volatile fields of the host plugin's `Config` schema. Saves go through the
 * settings service (`configForms` → Host `settings`), are persisted into the
 * active profile's Cordis patch, and reach the running plugin in place — no
 * reload of the plugin, no YAML editing.
 *
 * The page is registered only while the Host actually serves this namespace, so
 * a deployment that disabled the plugin shows no trace of it.
 *
 * The page also carries a small "display" block: the narration only helps if the
 * user can actually see the process text, so the block writes the Chat surface's
 * own settings through the same settings service. Presets and reset target only
 * the display fields offered by this host, and only on explicit user action.
 *
 * @module dsh-interim-narration/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-interim-narration',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // Only modules available in the shell's frozen module table.
    const react = require('react')

    /** Settings namespace: the loader entry id of the host plugin row. */
    const SETTINGS_NS = 'dsh-interim-narration'

    /** Key of the row this page configures: `<bundle package>#<row id>`. */
    const ROW_KEY = 'dsh-interim-narration#dsh-interim-narration'

    /** Chat preferences are served independently from narration settings. */
    const CHAT_SETTINGS_NS = 'ui-chat'

    /** Slash command contributed to the composer's `/` menu (newer hosts only). */
    const COMMAND_NAME = 'narration'

    /** Host route that reads/applies/reverts the local ui-chat fold patch. */
    const FOLD_PATCH_ROUTE = '/dsh-interim-narration/fold-patch'
    const PANEL_ID = 'interim-narration'

    /** Dictionary namespace owned by this plugin. */
    const LOCALE_NS = 'interimNarration'

    /** Fields the settings page edits (all `.volatile()` in the host schema). */
    const EDITABLE = [
      'enabled',
      'liveProgress',
      'longWaitProgress',
      'style',
      'contract',
      'maxSentences',
      'minToolCalls',
      'language',
      'debug',
      'reportBlockers',
      'ackSteering',
      'announcePlan',
      'reminder',
      'enforce',
      'escalateAfter',
      'subagents',
    ]

    /** Fallback values, used only before the first Host snapshot arrives. */
    const DEFAULTS = {
      enabled: true,
      liveProgress: true,
      longWaitProgress: false,
      style: 'standard',
      contract: 'full',
      maxSentences: 0,
      minToolCalls: 2,
      language: 'auto',
      debug: false,
      reportBlockers: true,
      ackSteering: true,
      announcePlan: true,
      reminder: true,
      enforce: true,
      escalateAfter: 1,
      subagents: 'inherit',
    }

    /** Version compiled into the client bundle; kept in step with package.json by a test. */
    const PLUGIN_VERSION = '1.10.7'
    const PROGRESS_KEY = 'interimNarrationProgress'

    /** Fields owned by each settings tab (interjection has none: it is a patch). */
    const TAB_FIELDS = {
      basic: ['enabled', 'liveProgress', 'longWaitProgress', 'style', 'contract', 'maxSentences', 'minToolCalls', 'language'],
      prompt: ['announcePlan', 'reminder', 'subagents', 'enforce', 'escalateAfter'],
      advanced: ['reportBlockers', 'ackSteering', 'debug'],
    }

    const STEP_FIELDS = ['transcriptView', 'collapseTiming']
    const DISPLAY_FIELDS = [...STEP_FIELDS, 'foldedReplies']
    const COLLAPSE = { transcriptView: 'standard', collapseTiming: 'completion', foldedReplies: 'final' }
    const EXPAND = { transcriptView: 'detailed', collapseTiming: 'next-input', foldedReplies: 'all' }
    const FIXED_PROMPTS = [
      { language: 'zh', label: 'fixedChinese' },
      { language: 'en', label: 'fixedEnglish' },
    ]

    /** Sentences a preset allows; mirrors STYLE_SENTENCES in the host half. */
    const STYLE_BUDGET = { concise: 2, standard: 3, verbose: 5 }

    // ── Prompt builders (mirror of lib/core.js) ───────────────────────────────
    // The settings page previews exactly what the host injects. The browser half
    // cannot import host code, so the wording templates are duplicated here and
    // `test/client-smoke.mjs` compares the two implementations so they cannot
    // drift apart silently. Keep this block in sync with lib/core.js.

    function budget(max, english = false) {
      if (max === 1) return english ? 'one sentence' : '1 句'
      return english ? `1–${max} sentences` : `1–${max} 句`
    }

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
    function zhText(opts) {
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
    function enText(opts) {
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
    function zhCompact(opts) {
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
    function enCompact(opts) {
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
    function zhReminder(opts) {
      const min = opts.minToolCalls ?? DEFAULTS.minToolCalls
      const opening = opts.announcePlan
        ? `调用第一个工具之前，用 ${budget(Math.min(opts.maxSentences ?? 2, 2))}正文说清目标和第一步。`
        : ''
      return `## 过程叙述提醒

${opening}${nextBatch(min)}在批次间用 ${budget(opts.maxSentences ?? STYLE_BUDGET.standard)}正文交代新进展和下一步。需要汇报时，先发用户可见的正文，再调用工具，两者在同一次回复里。没有新信息不重复；完成就直接给答案。
`
    }

    /** Short English reminder registered near the end of the system prompt. */
    function enReminder(opts) {
      const min = opts.minToolCalls ?? DEFAULTS.minToolCalls
      const opening = opts.announcePlan
        ? `Before the first tool call, state the goal and first step in ${budget(Math.min(opts.maxSentences ?? 2, 2), true)}. `
        : ''
      return `## Narration reminder

${opening}${min ? nextBatch(min, true) + 'report' : 'Report'} new progress and the next step between batches in ${budget(opts.maxSentences ?? STYLE_BUDGET.standard, true)} of plain text. When due, send public text first, then call the tool in the same response. Skip repeats. When done, give the answer directly.
`
    }

    /**
     * Extra Chinese line appended to the reminder after silent tool steps.
     *
     * The preview simulates continuous silence, not a recovery and relapse.
     */
    function zhEscalation() {
      return '- 注意：最近一轮出现过工具调用前没有正文说明的情况。若还要用工具，先用一句正文告诉用户已确认的结果、阻碍或下一步，再调用工具；已说明或只剩最终回答时跳过。'
    }

    /** Extra English line appended to the reminder after silent tool steps. */
    function enEscalation() {
      return '- Note: a recent turn called a tool without any narration. If you need more tools, send one public sentence about a verified result, blocker or next step first. Skip if already covered or ready to answer.'
    }

    const FOLLOW_UP_GAP = 3
    function followUp(english) {
      return english
        ? '- Progress check: before using more tools, write one visible sentence with a verified result or blocker and the next action. No recap if ready to answer.'
        : '- 进度检查：若还要用工具，先用一句可见正文告诉用户刚确认的结果或遇到的阻碍，以及下一步要做什么。只剩最终回答时跳过。'
    }

    // A short task may skip intermediate notes, but not an enabled opening.
    function noteDue(config, toolCalls, missedOpening) {
      return (config.announcePlan && missedOpening) || toolCalls > config.minToolCalls
    }

    function previewLevel(config, { silentSteps = 0, toolCalls = silentSteps, missedOpening = true, callsBeforeLastThree }) {
      if (!config.enforce || !Number.isFinite(silentSteps) || silentSteps < config.escalateAfter ||
          !noteDue(config, toolCalls, missedOpening)) return 0
      return silentSteps >= config.escalateAfter + FOLLOW_UP_GAP &&
        noteDue(config, callsBeforeLastThree ?? toolCalls - FOLLOW_UP_GAP, missedOpening) ? 2 : 1
    }

    // Like resolveLanguage on the Host, but keep Auto visible as a choice. A
    // legacy region tag affects presentation, never the underlying draft.
    function languageChoice(language) {
      const tag = typeof language === 'string' ? language.trim().toLowerCase() : ''
      return /^en\b/.test(tag) ? 'en' : /^zh\b/.test(tag) ? 'zh' : 'auto'
    }

    /** Normalize a draft config the way the host's `resolveConfig` does. */
    function resolveLocal(raw) {
      const style = Object.hasOwn(STYLE_BUDGET, raw?.style) ? raw.style : 'standard'
      const configured = Number.isFinite(raw?.maxSentences) ? raw.maxSentences : 0
      return {
        enabled: raw?.enabled !== false,
        style,
        contract: raw?.contract === 'compact' ? 'compact' : 'full',
        maxSentences: configured === 0 ? STYLE_BUDGET[style] : configured,
        minToolCalls: Number.isFinite(raw?.minToolCalls) ? raw.minToolCalls : 2,
        language: languageChoice(raw?.language),
        announcePlan: raw?.announcePlan !== false,
        reportBlockers: raw?.reportBlockers !== false,
        ackSteering: raw?.ackSteering !== false,
        reminder: raw?.reminder !== false,
        enforce: raw?.enforce !== false,
        escalateAfter: Number.isFinite(raw?.escalateAfter) ? raw.escalateAfter : 1,
        // Install-time overrides still shape what the host injects, so the
        // preview has to accept them even though the page never edits them.
        text: typeof raw?.text === 'string' ? raw.text : '',
        extra: typeof raw?.extra === 'string' ? raw.extra : '',
      }
    }

    /**
     * Preview of exactly what the host builds for the given draft.
     *
     * `language: auto` needs the user's own message to decide, so the preview
     * renders Chinese for it and says so in the note.
     */
    function previewFor(raw, options = {}) {
      const config = resolveLocal(raw)
      if (!config.enabled) return { text: '', reminder: '', chars: 0, reminderChars: 0, approxTokens: 0 }
      const useEnglish = config.language === 'en' || (config.language === 'auto' && options.language === 'en')
      const opts = {
        style: config.style,
        maxSentences: config.maxSentences,
        minToolCalls: config.minToolCalls,
        announcePlan: config.announcePlan,
        reportBlockers: config.reportBlockers,
        ackSteering: config.ackSteering,
      }
      const builtIn = config.contract === 'compact'
          ? useEnglish
            ? enCompact(opts)
            : zhCompact(opts)
          : useEnglish
            ? enText(opts)
            : zhText(opts)
      // `text` replaces the built-in contract when it is set; `extra` is
      // appended to whichever body wins. Both are install-time overrides, so a
      // preview that ignored them would show text the model never receives.
      const body = config.text.trim() === '' ? builtIn : config.text
      const text = config.extra.trim() === '' ? body : `${body}\n${config.extra.trim()}\n`
      let reminder = config.reminder ? (useEnglish ? enReminder(opts) : zhReminder(opts)) : ''
      const level = previewLevel(config, options)
      if (reminder && level) {
        const line = level === 2 ? followUp(useEnglish) : useEnglish ? enEscalation() : zhEscalation()
        reminder = `${reminder.trimEnd()}\n${line}\n`
      }
      const chars = text.length
      const reminderChars = reminder.length
      return {
        text,
        reminder,
        chars,
        reminderChars,
        approxTokens: Math.ceil((chars + reminderChars) / 2.5),
      }
    }

    /** English copy. */
    const en = {
      title: 'Interim narration',
      headerSub: 'Save to update tool progress and the next reply’s instructions. Chat display changes apply immediately.',
      description:
        'Make the model narrate its progress in plain reply text between tool calls (detail level, sentence budget, language).',
      enabled: 'Enable interim narration',
      enabledHint: 'Ask for progress in ordinary chat text before tool calls. Whether it appears depends on the model and its connection. See Prompt for the instructions. Turning this off also hides tool progress.',
      liveProgress: 'Show tool progress',
      liveProgressHint: 'After about half a second without a concrete update, show the return count and which tool categories are still pending in a mixed batch. “One moment, please” keeps the strip visible. No extra model calls.',
      progressDisabled: 'Enable interim narration first. Your preference is kept.',
      longWaitProgress: 'Also show progress after 30 seconds for batches with a note',
      longWaitProgressHint: 'If a batch with a note still has no new reply after 30 seconds, show pending calls or “Waiting for the assistant”. No new chat message.',
      needsProgress: 'Turn on “Show tool progress” first. Your preference is kept.',
      waitNotOffered: 'The running plugin doesn’t offer the 30-second progress option.',
      progressNotOffered: 'The running plugin doesn’t offer “Show tool progress” or the 30-second option.',
      progressReload: 'Use “Check versions” below. After an update, refresh the page. If the option is still missing, restart DSH.',
      progressReviewDraft: 'Refreshing or restarting discards unsaved changes. Review your edits first.',
      progressTitle: 'Tool activity',
      progressPrevious: 'Previous: {action} · {count} returned',
      progressCurrent: 'Now: {action}',
      progressCount: 'Returned {done}/{total}',
      progressRequested: '{total} calls requested',
      progressRequestedOne: 'One call requested',
      progressPending: '{count} pending',
      progressPendingTitle: 'Pending: ',
      progressPendingItem: '{action} ({count})',
      progressPendingOther: 'Other tools',
      progressPendingRest: 'Other calls ({count})',
      progressPendingSeparator: ', ',
      progressTurn: 'Calls this turn: {count}',
      progressFailed: 'Errors: {count}',
      progressCancelled: 'Cancelled: {count}',
      progressWaiting: 'Waiting for the assistant',
      progressElapsed: 'Batch started {seconds}s ago',
      progressObserved: 'Batch: at least {seconds}s elapsed',
      actionRead: 'File reads',
      actionDocument: 'Document processing',
      actionFind: 'Search',
      actionWeb: 'Web lookup',
      actionEdit: 'File changes',
      actionCommand: 'Commands',
      actionDelegate: 'Delegation',
      actionInspect: 'Inspection',
      actionTasks: 'Task management',
      actionWait: 'Result checks',
      actionPair: '{first}, {second}',
      actionMore: '{actions} and more',
      actionOther: 'Tool call',
      style: 'Narration detail',
      styleConcise: 'Concise (2 sentences)',
      styleStandard: 'Standard (3 sentences)',
      styleVerbose: 'Verbose (5 sentences)',
      contract: 'Prompt contract',
      contractFull: 'Full (explanatory)',
      contractCompact: 'Compact (same rules, fewer words)',
      contractHint: 'Compact shortens the instructions, not the progress notes. To shorten the notes, lower the sentence limit.',
      previewTitle: 'Prompt preview',
      previewMeta: '{chars} characters · ~{tokens} tokens',
      previewAuto: 'Auto uses Chinese in this preview.',
      previewNote: 'Install-time overrides (text/extra) are only visible if the host provides them.',
      previewSteps: 'Simulated silent steps (one call per step, no opening)',
      previewThreshold: 'Short-task limit: {limit} calls. In this example, reminders follow batches {count} and {follow}.',
      previewFollow: 'Second reminder active. Unbroken silence won’t trigger a third.',
      previewActive: 'Extra reminder triggered. See the last line below.',
      previewIdle: 'No extra reminder for this example.',
      previewOff: 'Narration is off. Neither prompt section is sent.',
      previewNoReminder: 'Only the main instructions are sent. The end reminder is off.',
      previewStatic: 'The end reminder stays in place. Silent steps add no extra reminder.',
      fixedTitle: 'Stable prompts for long chats',
      fixedHint: 'Pin the built-in prompt language and turn off escalation. Save to apply. Reset the language in Basics, not on this tab. Cache hits depend on the provider.',
      fixedChinese: 'Use Chinese · no escalation',
      fixedEnglish: 'Use English · no escalation',
      maxSentences: 'Sentences per note',
      minToolCalls: 'Short-task limit (tool calls)',
      minToolCallsHint: 'If the next batch takes you over the limit, report new progress before it. Parallel calls count separately. The opening has its own switch.',
      language: 'Prompt language',
      languageHint: 'This sets the language of the built-in instructions, not the reply. Auto uses the first identifiable language each turn.',
      languageAuto: 'Auto (follow the language of your message)',
      languageZh: 'Chinese',
      languageEn: 'English',
      debug: 'Write debug log',
      debugHint: 'Writes start-up and setting-change lines to dsh-interim-narration.log in the DSH home; only useful when troubleshooting.',
      reportBlockers: 'Explain blockers first',
      reportBlockersHint: 'When a tool fails or the plan changes, it first tells you what happened and what it means, then adapts.',
      ackSteering: 'Acknowledge user interjections',
      ackSteeringHint: 'If you send a message while it is working, it answers you in one sentence first, then continues the original task.',
      announcePlan: 'Open with your understanding and plan',
      announcePlanHint: 'When tools are needed, ask for the goal and first step before the first call. Direct answers need no preamble.',
      reminder: 'Add a short reminder at the end of the prompt',
      reminderHint: 'Repeats the same request in one short line at the end of the system prompt, so long tasks are less likely to forget it.',
      enforce: 'Escalate after a silent step',
      enforceHint: 'After a missed note, remind once, then again after three more quiet batches. If progress resumes and stops for three batches, supported routes can send a third and final reminder. Changes may reduce cache hits.',
      needsReminder: 'Turn on narration in Basics and the reminder above first. Your settings are kept.',
      needsEnforcement: 'Turn on escalation above to change this threshold.',
      escalateAfter: 'Escalate after this many silent steps',
      escalateAfterHint: 'Consecutive silent batches required. Short tasks may stay quiet unless an opening is due.',
      subagents: 'Subagent sessions',
      subagentsHint: 'Subagents are the helpers the main agent starts for parallel or delegated work.',
      subagentInherit: 'Narrate like the main agent',
      subagentSkip: 'Skip (main agent only)',
      styleHint: 'Concise / Standard / Verbose allow up to 2 / 3 / 5 sentences. Set a different limit below.',
      maxSentencesHint: '0 = use the number that comes with the preset; 1-10 fixes this number instead.',
      maxSentencesFollow: 'Following the preset: {count} sentences',
      sectionBasic: 'Basics',
      sectionPrompt: 'Opening and reminder',
      sectionAdvanced: 'Advanced',
      sectionDisplay: 'Display in the chat',
      navLabel: 'Interim narration',
      tabBasic: 'Basics',
      tabPrompt: 'Prompt',
      tabDisplay: 'Display',
      tabInterjection: 'Interjections',
      tabAdvanced: 'Advanced',
      versionCurrent: 'Interface version {version}',
      versionCheck: 'Check versions',
      versionChecking: 'Checking versions…',
      versionLatest: 'npm latest {version} — you are up to date',
      versionUpdate: 'npm has a newer release: {version}. Check the installation source in Plugins before updating.',
      versionAhead: 'This installation is newer than npm {version}. No downgrade needed.',
      versionMismatch: 'The host is running plugin version {version}, which differs from the interface.',
      versionRefresh: 'Refresh the page. If the versions still differ, restart DSH.',
      versionFilesNewer: 'The plugin files are at {fileVersion}, but DSH is still running {version}. Skipped npm.',
      versionRestart: 'Once your work is saved, restart DSH to load the updated files.',
      versionFilesDiffer: 'Plugin files: {fileVersion}. Running version: {version}. Skipped npm.',
      versionReviewSource: 'Check the installation source in Plugins before restarting DSH.',
      versionInvalid: 'Could not verify the version information. Try again later.',
      versionFailed: 'Could not reach npm. Check the host’s network connection and try again.',
      versionService: 'npm could not provide the package version. Try again later.',
      versionLimited: 'npm is limiting requests. Wait a few minutes before checking again.',
      versionTimeout: 'The version check timed out. Try again later.',
      versionHostUnavailable: 'Could not contact the plugin. Reconnect to DSH and try again.',
      versionHint:
        'Checks the interface, host and available plugin files before querying npm. Nothing is installed.',
      interjectionStale:
        'The installation has changed since the previous patch. Compatibility was checked again.',
      introBasic: 'Choose how often to ask for notes, how long they can be and whether to show tool activity separately.',
      introPrompt: 'Choose when to ask for progress and preview the instructions generated from your draft.',
      introDisplay: 'Whether the process stays open or folds away in the chat. This does not change what the model writes.',
      introInterjection: 'What happens when you send a message while it is still working, plus an optional local fix.',
      introAdvanced: 'Two behaviour switches and one log switch for troubleshooting. You normally leave these alone.',
      interjectionExample:
        'For example, if you add “check the price too” during a search, DSH may keep the groups separate so your message stays visible.',
      interjectionEffect:
        'This does not affect narration or the regular folding presets on the Display tab.',
      resetField: 'Reset to default',
      resetAll: 'Reset narration settings',
      resetPage: 'Reset this page',
      resetDisplay: 'Restore inherited chat settings',
      narrationDraft: 'These unsaved changes are for narration, not chat display.',
      visibilityCurrent: 'Current',
      visibilityFolded: 'After the answer, expand the completed steps to read existing notes. Expanding cannot add a note that was never received.',
      commandLabel: '/narration — narration settings',
      commandDescription: 'Change narration, prompt language and reminders, or chat display.',
      commandGroupStyle: 'Detail',
      commandGroupSwitch: 'On / off',
      commandGroupDisplay: 'Chat display',
      commandTurnOn: 'Turn narration on',
      commandTurnOff: 'Pause narration',
      commandDisplayVisible: 'Keep the process visible (Detailed + On next message)',
      commandDisplayDefault: 'Fold after answer (Standard + Final answer only)',
      commandDisplaySteps: 'Fold work steps after the answer (Standard)',
      commandDisplayUnavailable: 'Chat settings changed or are unavailable. Reopen /narration to see the available presets.',
      commandSearchPlaceholder: 'Filter…',
      commandSearchEmpty: 'No matches',
      visibilityTitle: 'Display in the chat',
      visibilityDescription: 'Changes apply to DSH chat immediately. Restoring inherited settings does not apply a preset.',
      visibilityStepsOnly: 'This DSH can fold work steps, but cannot choose which replies remain visible. The presets change only the display mode and timing.',
      visibilityUnverified: 'Could not verify the available chat settings. Reconnect to DSH or refresh the page before trying again.',
      transcriptView: 'Work-step display',
      viewCompact: 'Compact',
      viewStandard: 'Standard',
      viewDetailed: 'Detailed',
      viewVerbose: 'Fully expanded',
      collapseTiming: 'Collapse work steps',
      collapseCompletion: 'After the answer finishes',
      collapseNextInput: 'On the next message',
      foldedReplies: 'Replies kept after collapse',
      repliesAll: 'All replies (keeps the narration)',
      repliesFinal: 'Final answer only',
      presetCollapse: 'Recommended: fold after the answer',
      presetCollapseHint: 'One click sets: Standard + fold after the answer + keep only the final answer.',
      presetExpand: 'Keep the process visible',
      presetExpandHint: 'One click sets: Detailed + fold only on your next message + keep all replies.',
      visibilitySaved: 'Display updated',
      visibilityReset: 'Inherited chat settings restored',
      visibilityPreset: 'Display preset applied',
      visibilityUnconfirmed: 'Could not confirm the change. Check the current chat settings before trying again.',
      writeRejected: 'The host declined the change. Check the latest settings before retrying.',
      loading: 'Loading settings…',
      readOnly: 'These settings are read-only.',
      changedElsewhere: 'Settings changed elsewhere. Check the fields you edited before saving:',
      keepEdits: 'Keep my edits on the latest settings',
      keepSupportedEdits: 'Keep only edits supported by this host',
      resetDone: 'Reset complete. Other changes are still unsaved.',
      visibilityUnavailable: 'The chat display settings are unavailable in this build.',
      visibilityNote: 'Same switches as Settings → General → Work-step display. Only clicking here changes them; the plugin never edits them by itself.',
      sectionInterjection: 'Mid-turn messages',
      interjectionDescription:
        'After a mid-turn message DSH may only allow folding individual groups. A local patch is available only for compatible legacy builds.',
      interjectionStatus: 'Status: {state}',
      interjectionPatched: 'enabled — restart DSH to load it',
      interjectionOriginal: 'not enabled',
      interjectionMixed: 'ambiguous or incomplete match — changes blocked',
      interjectionUnknown: 'this build does not support the patch — narration is unaffected',
      interjectionBlocked: 'The runtime or backup could not be verified. File changes are disabled.',
      interjectionLoading: 'Checking compatibility…',
      interjectionSaving: 'Applying your change…',
      interjectionRetry: 'Check status again',
      interjectionUnconfirmed: 'The result is unknown. Check status again before doing anything else.',
      interjectionMissing: 'app.asar not found',
      interjectionEnable: 'Enable the patch',
      interjectionDisable: 'Revert to the original bundle',
      interjectionSaved: 'Patch written. Restart DSH for it to take effect.',
      interjectionReverted: 'Reverted. Restart DSH for it to take effect.',
      interjectionFailed: 'The patch could not be changed',
      interjectionUnavailable: 'Could not read the patch status. Check the connection and permissions.',
      interjectionNote:
        'An explicit change rewrites the local app.asar and requires a restart. Do not restore a backup from a different DSH build.',
      note: 'Order, fully custom prompt text and other install-time options still live in the profile Cordis patch.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      discard: 'Discard changes',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      narrationChanged: 'Settings changed or are unavailable. Nothing was submitted. Check the latest values first.',
      narrationUnconfirmed: 'Could not confirm the change. Unsaved edits are still on this page. Check the current settings before retrying.',
    }

    /** Simplified Chinese copy. */
    const zh = {
      title: '过程叙述',
      headerSub: '保存后更新工具进度设置，提示词用于下一次回复。聊天显示设置选中即生效。',
      description: '让模型在工具调用之间用正文说明进展（详细度、句数、语言等）。',
      enabled: '启用过程叙述',
      enabledHint: '提醒助手在调用工具前用聊天正文说明进展。能否看到说明取决于模型和接入方式，可在「提示词」里查看要求。关闭后，工具进度也会隐藏。',
      liveProgress: '显示工具进度',
      liveProgressHint: '约半秒没有具体说明时，在输入框上方显示本批返回数。多种工具一起调用时，还会列出未返回的工具类别和次数。只说「继续」「稍等一下」时保留，有具体说明或回答结束时收起。不增加模型调用。',
      progressDisabled: '请先启用过程叙述。当前选择会保留。',
      longWaitProgress: '已有说明时，等待 30 秒后也显示进度',
      longWaitProgressHint: '本批工具调用开始后，30 秒仍无新回复时，显示未返回的调用或「等待助手响应」。不会新增聊天消息。',
      needsProgress: '请先开启「显示工具进度」。当前选择会保留。',
      waitNotOffered: '当前运行的插件未提供「已有说明时，等待 30 秒后也显示进度」选项。',
      progressNotOffered: '当前运行的插件未提供「显示工具进度」和 30 秒进度选项。',
      progressReload: '可在页底点「检查版本」。刚更新过插件时，先刷新页面；仍看不到就重启 DSH。',
      progressReviewDraft: '刷新或重启会丢失未保存的更改，请先核对草稿。',
      progressTitle: '工具进度',
      progressPrevious: '上批{action}已返回 {count} 次',
      progressCurrent: '本批{action}',
      progressCount: '本批已返回 {done}/{total}',
      progressRequested: '已发起 {total} 次调用',
      progressRequestedOne: '已发起 1 次调用',
      progressPending: '还有 {count} 次调用未返回',
      progressPendingTitle: '未返回：',
      progressPendingItem: '{action} {count} 次',
      progressPendingOther: '其他工具',
      progressPendingRest: '其余共 {count} 次',
      progressPendingSeparator: '、',
      progressTurn: '本轮调用 {count} 次',
      progressFailed: '{count} 次报错',
      progressCancelled: '{count} 次取消',
      progressWaiting: '等待助手响应',
      progressElapsed: '本批已过 {seconds} 秒',
      progressObserved: '本批至少已过 {seconds} 秒',
      actionRead: '文件读取',
      actionDocument: '文档处理',
      actionFind: '内容检索',
      actionWeb: '联网查询',
      actionEdit: '文件修改',
      actionCommand: '命令执行',
      actionDelegate: '任务委派',
      actionInspect: '信息核对',
      actionTasks: '任务管理',
      actionWait: '结果查询',
      actionPair: '{first}、{second}',
      actionMore: '{actions}等',
      actionOther: '工具调用',
      style: '叙述详细度',
      styleConcise: '简洁（2 句）',
      styleStandard: '标准（3 句）',
      styleVerbose: '详细（5 句）',
      contract: '提示词契约',
      contractFull: '完整（含解释）',
      contractCompact: '精简（规则相同、少解释）',
      contractHint: '「精简」缩短的是给模型的提示词。想让每段进度更短，可调低下方的句数上限。',
      previewTitle: '提示词预览',
      previewMeta: '{chars} 字符 · 约 {tokens} tokens',
      previewAuto: '自动语言在这里按中文展示。',
      previewNote: '若宿主未提供安装时的覆盖项（text/extra），预览不会显示这些内容。',
      previewSteps: '模拟连续静默步数（未开场，每步一次调用）',
      previewThreshold: '短任务上限为 {limit} 次调用。按此示例，第 {count} 批后首次提醒，第 {follow} 批后再提醒一次。',
      previewFollow: '已触发第二次提醒。一直没有进展说明时，不会触发第三次。',
      previewActive: '已触发加压提醒，见下方预览最后一行。',
      previewIdle: '此示例不追加提醒。',
      previewOff: '过程叙述已关闭，不发送这两段提示词。',
      previewNoReminder: '只发送主提示词。末尾提醒已关闭。',
      previewStatic: '保留静态末尾提醒，不因静默追加说明。',
      fixedTitle: '长会话：固定提示词',
      fixedHint: '只固定内置提示词语言并关闭静默加压，点「保存」后生效。语言在「基本」页重置，不随本页重置。是否命中缓存取决于模型服务。',
      fixedChinese: '固定中文 · 关闭加压',
      fixedEnglish: '固定英文 · 关闭加压',
      maxSentences: '每段最多句数',
      minToolCalls: '短任务上限（工具调用次数）',
      minToolCallsHint: '算上下一批会超过上限时，有新进展就先说再调用。并行调用分别计数，开场说明单独控制。',
      language: '提示词语言',
      languageHint: '只影响内置提示词，不限定回答语言。自动模式以本轮第一条能判断语言的用户消息为准。',
      languageAuto: '自动（跟随你消息的语言）',
      languageZh: '中文',
      languageEn: 'English',
      debug: '写入调试日志',
      debugHint: '把启动和配置变更记录写进 DSH 主目录的 dsh-interim-narration.log；只有排查问题时才需要打开。',
      reportBlockers: '遇到阻碍先说明',
      reportBlockersHint: '工具失败或计划要变时，先告诉你出了什么事、有什么影响，再说怎么调整。',
      ackSteering: '回应中途插话',
      ackSteeringHint: '你在它干活时插一句话，它会先回你一句，再接着做原来的事。',
      announcePlan: '开场先说理解与计划',
      announcePlanHint: '要用工具时，先说清目标和第一步。不用工具就直接回答。',
      reminder: '在提示词末尾加一条提醒',
      reminderHint: '在系统提示末尾再放一小段同样的要求；任务很长时，模型不容易忘记叙述。',
      enforce: '静默后自动加压提醒',
      enforceHint: '漏掉说明时提醒一次，再连续静默三批时提醒第二次。之后若恢复汇报又静默三批，支持的接口可再提醒一次。提示词变化可能降低缓存命中率。',
      needsReminder: '请先在「基本」启用过程叙述，并打开上方的末尾提醒。已有设置会保留。',
      needsEnforcement: '打开上方的静默加压提醒后，可调整步数。',
      escalateAfter: '连续静默几步后加压',
      escalateAfterHint: '按连续静默的工具批次计数。短任务可以安静完成，但开启了开场说明时仍需开场。',
      subagents: '子代理会话',
      subagentsHint: '子代理是主代理为并行或委派任务临时开的小助手。',
      subagentInherit: '和主代理一样叙述',
      subagentSkip: '跳过（只让主代理叙述）',
      styleHint: '「简洁／标准／详细」每段最多 2／3／5 句。下方可单独设置上限。',
      maxSentencesHint: '0 = 跟随档位；填 1–10 表示每段最多写几句，不要求写满。',
      maxSentencesFollow: '跟随档位：{count} 句',
      sectionBasic: '基本',
      sectionPrompt: '开场与提醒',
      sectionAdvanced: '进阶',
      sectionDisplay: '聊天里的显示',
      navLabel: '过程叙述',
      tabBasic: '基本',
      tabPrompt: '提示词',
      tabDisplay: '显示',
      tabInterjection: '插话',
      tabAdvanced: '高级',
      versionCurrent: '当前界面版本 {version}',
      versionCheck: '检查版本',
      versionChecking: '正在检查版本…',
      versionLatest: 'npm 最新 {version}，已是最新',
      versionUpdate: 'npm 有新版 {version}。升级前请在「插件」里核对安装来源。',
      versionAhead: '本机版本比 npm 的 {version} 更新，无需降级。',
      versionMismatch: 'DSH 正在运行的插件版本是 {version}，与界面版本不同。',
      versionRefresh: '请刷新页面；若仍不一致，再重启 DSH。',
      versionFilesNewer: '插件文件已是 {fileVersion}，DSH 仍在运行 {version}。本次未查询 npm。',
      versionRestart: '保存手头的工作后，重启 DSH 加载新版。',
      versionFilesDiffer: '插件文件版本为 {fileVersion}，与正在运行的 {version} 不同。本次未查询 npm。',
      versionReviewSource: '重启 DSH 前，请在「插件」里核对安装来源。',
      versionInvalid: '无法核实版本信息，请稍后重试。',
      versionFailed: '无法连接 npm，请检查运行 DSH 的设备能否联网，然后重试。',
      versionService: 'npm 暂时无法提供插件版本，请稍后重试。',
      versionLimited: 'npm 暂时限制了请求次数，请等几分钟再查。',
      versionTimeout: '检查版本超时，请稍后重试。',
      versionHostUnavailable: '无法联系插件，请重新连接 DSH 后重试。',
      versionHint: '先核对界面、运行中的插件和可读取的插件文件，再查 npm。检查不会安装或更新插件。',
      interjectionStale:
        '上次启用后安装文件有变化，已重新检查兼容性。',
      introBasic: '调整过程说明的频率和长度。工具进度可以单独关闭，不影响文字叙述。',
      introPrompt: '选择何时提醒助手说明进展，预览当前草稿生成的提示词。',
      introDisplay: '决定聊天里这些过程文字是收起还是留着；不影响模型实际怎么写。',
      introInterjection: '解释「你在它干活时插话」会发生什么，以及一个可选的修复补丁。',
      introAdvanced: '两个行为开关和一个排查用的日志开关，平时不用动。',
      interjectionExample:
        '例如，它正在查资料，你补一句「顺便看下价格」。为保留这条消息的位置，DSH 可能把前后的步骤分开显示。',
      interjectionEffect: '不影响过程叙述，也不影响「显示」页中普通轮次的折叠设置。',
      resetField: '恢复默认',
      resetAll: '重置叙述设置',
      resetPage: '本页恢复默认',
      resetDisplay: '恢复继承的聊天设置',
      narrationDraft: '下方的保存和撤销只针对未保存的叙述设置，不影响聊天显示。',
      visibilityCurrent: '当前',
      visibilityFolded: '回答结束后过程会收起。展开已完成的步骤可查看已有说明；如果没收到正文，展开也不会补出说明。',
      commandLabel: '/narration 过程叙述',
      commandDescription: '调整叙述开关、详细度、提示词语言与提醒，或切换聊天显示。',
      commandGroupStyle: '叙述详细度',
      commandGroupSwitch: '开关',
      commandGroupDisplay: '聊天显示',
      commandTurnOn: '开启过程叙述',
      commandTurnOff: '暂停过程叙述',
      commandDisplayVisible: '让过程全程可见（详细 + 下次输入时）',
      commandDisplayDefault: '回答结束后收起（标准 + 仅最终回答）',
      commandDisplaySteps: '回答结束后收起工作步骤（标准）',
      commandDisplayUnavailable: '聊天显示设置已变化或暂不可用，请重新打开 /narration 查看可用预设。',
      commandSearchPlaceholder: '筛选…',
      commandSearchEmpty: '没有匹配项',
      visibilityTitle: '聊天里的显示',
      visibilityDescription: '修改会立即应用到 DSH 聊天。恢复继承的设置不会套用推荐预设。',
      visibilityStepsOnly: '当前 DSH 能收起工作步骤，但不能选择收起后保留哪些回复。两个预设只改变展示方式和收起时机。',
      visibilityUnverified: '暂时无法确认可用的聊天设置，请重新连接 DSH 或刷新页面后再试。',
      transcriptView: '工作步骤展示',
      viewCompact: '简洁',
      viewStandard: '标准',
      viewDetailed: '详细',
      viewVerbose: '完全展开',
      collapseTiming: '工作步骤收起时机',
      collapseCompletion: '回答结束后',
      collapseNextInput: '下次有新消息时',
      foldedReplies: '收起后显示的回复',
      repliesAll: '全部回复（保留过程叙述）',
      repliesFinal: '仅最终回答',
      presetCollapse: '推荐：回答结束后自动收起',
      presetCollapseHint: '一次设成：标准 + 回答结束就收起 + 只保留最终回答。',
      presetExpand: '全程展开过程',
      presetExpandHint: '一次设成：详细 + 下次发消息才收起 + 保留全部回复。',
      visibilitySaved: '显示设置已更新',
      visibilityReset: '已恢复继承的聊天设置',
      visibilityPreset: '已应用显示预设',
      visibilityUnconfirmed: '未能确认修改结果，请先核对当前聊天设置再试。',
      writeRejected: '宿主拒绝了这次修改，请核对最新设置后再试。',
      loading: '正在加载设置…',
      readOnly: '当前设置为只读。',
      changedElsewhere: '设置已在别处更改。草稿已保留，请核对以下字段后再保存：',
      keepEdits: '在最新设置上保留我的修改',
      keepSupportedEdits: '仅保留当前宿主支持的修改',
      resetDone: '已恢复所选设置，其他修改仍未保存。',
      visibilityUnavailable: '当前版本读不到聊天显示设置。',
      visibilityNote: '与「设置 → 通用 → 工作步骤展示」是同一组开关；只有你在这里点才会改，插件不会自动改。',
      sectionInterjection: '轮次内插话',
      interjectionDescription:
        '中途插话后，DSH 可能只允许按组折叠。下面的本机补丁只适用于通过兼容检查的旧版。',
      interjectionStatus: '当前状态：{state}',
      interjectionPatched: '已启用 —— 重启 DSH 后生效',
      interjectionOriginal: '未启用',
      interjectionMixed: '匹配不完整或有重复，已禁止修改',
      interjectionUnknown: '当前版本不支持此补丁，不影响正常叙述',
      interjectionBlocked: '运行文件或备份未通过校验，已禁止修改。',
      interjectionLoading: '正在检查兼容性…',
      interjectionSaving: '正在处理，请勿重复操作…',
      interjectionRetry: '重新检查状态',
      interjectionUnconfirmed: '结果未确认，请先重新检查状态，不要重复提交。',
      interjectionMissing: '找不到 app.asar',
      interjectionEnable: '启用补丁',
      interjectionDisable: '还原为原始文件',
      interjectionSaved: '已写入补丁，重启 DSH 后生效。',
      interjectionReverted: '已还原，重启 DSH 后生效。',
      interjectionFailed: '补丁操作失败',
      interjectionUnavailable: '无法读取补丁状态，请检查连接和访问权限。',
      interjectionNote:
        '只有主动操作才会替换本机的 app.asar，改动后需重启。请勿用其他 DSH 版本的备份还原。',
      note: '顺序、完全自定义提示词等安装时的选项，仍在 profile 的 Cordis patch 里改。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      discard: '撤销更改',
      unavailable: '该插件当前未加载，暂时无法配置。',
      narrationChanged: '设置已变化或暂不可用，本次未提交。请先核对最新设置。',
      narrationUnconfirmed: '未能确认修改结果。未保存的修改仍在本页，请先核对当前设置再试。',
    }

    // The host flips its brand from near-black to near-white in dark mode.
    // Keep the foreground paired with the fill, including in the sidebar.
    const surface = { background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)' }
    const contrast = { background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-base)' }
    const secondary = 'var(--dsw-alias-label-secondary)'
    const divider = '1px solid var(--dsw-alias-border-l1)'
    const outline = '1px solid var(--dsw-alias-border-l2)'
    const pageStyle = {
      display: 'flex', flexDirection: 'column', gap: '14px', width: '100%', minWidth: 0,
      boxSizing: 'border-box', margin: '0 auto', overflowWrap: 'anywhere', color: surface.color,
    }
    const tabStyle = {
      flex: '1 1 auto', minWidth: 0, font: 'inherit', fontSize: '13.5px',
      borderRadius: '9px', padding: '7px 12px', cursor: 'pointer',
    }
    const buttonStyle = {
      font: 'inherit', fontSize: '13px', padding: '7px 16px', borderRadius: '9px',
      maxWidth: '100%', overflowWrap: 'anywhere', cursor: 'pointer',
    }
    const inputStyle = {
      ...surface, height: '34px', minWidth: 0, maxWidth: '100%', font: 'inherit', fontSize: '13px',
      borderRadius: '9px', border: outline, boxSizing: 'border-box',
    }
    const S = {
      // The dock spans the conversation, not just the narrower input card.
      // Center a single content-sized group, including when the timer appears.
      progress: {
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: '4px 10px',
        width: 'fit-content', maxWidth: '100%', minWidth: 0, marginInline: 'auto',
        textAlign: 'center', overflowWrap: 'anywhere',
        fontSize: '12px', lineHeight: 1.5, fontVariantNumeric: 'tabular-nums',
        padding: '6px 10px', marginBottom: '6px', borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l1)', boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-secondary)',
      },
      progressAction: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 },
      progressItem: { display: 'inline-block', maxWidth: '100%', verticalAlign: 'baseline' },
      progressMeter: { width: '62px', height: '5px', accentColor: 'var(--dsw-alias-brand-primary)' },
      progressFailure: { color: 'var(--dsw-alias-state-error-primary)', fontWeight: 500 },
      root: { ...pageStyle, padding: '4px 0 20px', maxWidth: '920px' },
      // The sidebar panel host gives the panel a fixed height and does not
      // scroll it, so the page has to be its own scroll container there.
      panelRoot: {
        ...pageStyle,
        maxWidth: '1040px',
        height: '100%',
        minHeight: 0,
        overflowY: 'auto',
        padding: '22px min(5%, 26px) 48px',
      },
      header: {
        ...surface,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '14px',
        padding: '18px 20px',
        borderRadius: '16px',
        border: divider,
      },
      brandMark: {
        ...contrast,
        width: '40px',
        height: '40px',
        flex: '0 0 auto',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: '12px',
        fontSize: '19px',
        lineHeight: 1,
      },
      headerText: { display: 'flex', flexDirection: 'column', gap: '3px', flex: '1 1 13rem', minWidth: 0 },
      headerTitle: { fontSize: '16px', fontWeight: 700, letterSpacing: '0.2px', lineHeight: 1.35 },
      headerSub: { fontSize: '12px', lineHeight: 1.55, color: secondary },
      versionBox: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '10px',
        padding: '12px 14px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1)',
        minWidth: 0,
        overflowWrap: 'anywhere',
      },
      versionText: { fontSize: '13px', fontWeight: 600 },
      versionFeedback: { flexBasis: '100%', minWidth: 0, lineHeight: 1.6, fontSize: '13px', color: 'var(--dsw-alias-label-primary)' },
      versionHint: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      intro: {
        fontSize: '12.5px',
        lineHeight: 1.65,
        padding: '9px 12px',
        borderRadius: '9px',
        background: 'var(--dsw-alias-bg-layer-2)',
        borderInlineStart: '3px solid var(--dsw-alias-brand-primary)',
      },
      tabTrack: {
        display: 'flex',
        flexWrap: 'wrap',
        gap: '4px',
        padding: '4px',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: divider,
      },
      tab: { ...tabStyle, color: secondary, background: 'transparent', border: '1px solid transparent' },
      tabActive: { ...tabStyle, ...surface, fontWeight: 600, border: '1px solid var(--dsw-alias-brand-primary)' },
      card: {
        ...surface,
        display: 'flex',
        flexDirection: 'column',
        padding: '6px min(5%, 22px) 16px',
        borderRadius: '14px',
        border: divider,
      },
      row: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px 24px',
        padding: '14px 2px',
        borderBottom: divider,
      },
      rowText: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 15rem', minWidth: 0 },
      label: { fontSize: '13.5px', fontWeight: 500, lineHeight: 1.4 },
      hint: { fontSize: '12px', lineHeight: 1.55, color: secondary, maxWidth: '460px' },
      control: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, maxWidth: '100%' },
      number: { ...inputStyle, width: '96px', padding: '0 10px', textAlign: 'center' },
      select: { ...inputStyle, width: 'max-content', minWidth: 'min(200px, 80%)', padding: '0 8px', cursor: 'pointer' },
      check: {
        width: '18px',
        height: '18px',
        accentColor: 'var(--dsw-alias-brand-primary)',
        cursor: 'pointer',
      },
      footer: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', padding: '16px 2px 0' },
      button: { ...buttonStyle, ...surface, border: outline },
      buttonPrimary: { ...buttonStyle, ...contrast, border: '1px solid var(--dsw-alias-brand-primary)', fontWeight: 600 },
      buttonDisabled: { ...buttonStyle, color: secondary, cursor: 'default', border: divider, background: 'transparent' },
      reset: {
        font: 'inherit',
        width: '28px',
        height: '28px',
        flexShrink: 0,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 0,
        borderRadius: '8px',
        border: '1px solid transparent',
        background: 'transparent',
        color: secondary,
        fontSize: '14px',
        cursor: 'pointer',
      },
      status: {
        fontSize: '12px',
        ...surface,
        borderInlineStart: '3px solid var(--dsw-alias-state-success-primary)',
        padding: '3px 10px',
        borderRadius: '4px',
      },
      error: {
        fontSize: '12px',
        lineHeight: 1.6,
        ...surface,
        borderInlineStart: '3px solid var(--dsw-alias-state-error-primary)',
        padding: '9px 12px',
        borderRadius: '9px',
        whiteSpace: 'pre-wrap',
      },
      section: { display: 'flex', flexDirection: 'column', gap: '12px' },
      displayNote: { fontSize: '13px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },
      sectionHead: { display: 'flex', flexDirection: 'column', gap: '3px', paddingTop: '14px' },
      sectionTitle: { fontSize: '12px', fontWeight: 700, letterSpacing: '0.5px', textTransform: 'uppercase', color: secondary },
      preview: {
        margin: 0,
        padding: '12px 14px',
        maxHeight: '280px',
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
        fontSize: '12px',
        lineHeight: 1.65,
        fontFamily: 'ui-monospace, monospace',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: surface.color,
        border: divider,
        borderRadius: '10px',
      },
      note: { fontSize: '12px', lineHeight: 1.6, color: secondary, padding: '0 2px' },
    }

    /** Snapshot reader that tolerates a partial scope object. */
    function readSnapshot(scope) {
      try {
        if (scope && typeof scope.getSnapshot === 'function') return scope.getSnapshot() ?? {}
      } catch {
        // fall through to the neutral snapshot
      }
      return { status: 'unavailable', value: {}, revision: 0, writable: false }
    }

    // Keep the immutable form the draft started from, not the global mirror.
    // A reconnect can reuse a revision for different values or overrides.
    function editDraft(previous, snapshot, key, value) {
      const fields = { ...previous?.fields }
      const saved = snapshot.value?.[key] ?? DEFAULTS[key]
      // The select presents en-US as en, for example. Switching away and back
      // must not create an override, whether via the select or a preset.
      if (Object.is(value, saved) || (key === 'language' && value === languageChoice(saved))) delete fields[key]
      else fields[key] = value
      return Object.keys(fields).length ? {
        revision: previous?.revision ?? snapshot.revision, base: previous?.base ?? snapshot, fields,
      } : null
    }

    // Page and command share the same two-field intent.
    function fixedPromptDraft(previous, snapshot, language) {
      const next = editDraft(previous, snapshot, 'language', language)
      return editDraft(next, snapshot, 'enforce', false)
    }

    function reconcileDraft(previous, snapshot, cleared = []) {
      let next = null
      for (const [key, value] of Object.entries(previous?.fields ?? {})) {
        if (!cleared.includes(key)) next = editDraft(next, snapshot, key, value)
      }
      return next
    }

    function draftOps(edits) {
      return Object.entries(edits?.fields ?? {}).map(([key, value]) => value === undefined
        ? { op: 'unset', path: [key] }
        : { op: 'set', path: [key], value })
    }

    function sameSetting(a, b, key) {
      return Object.is(a.value?.[key], b.value?.[key]) &&
        Object.hasOwn(a.user ?? {}, key) === Object.hasOwn(b.user ?? {}, key) &&
        Object.is(a.user?.[key], b.user?.[key])
    }

    // These fields were added after the settings page shipped. Test the
    // resolved Host form, never the UI defaults or the user's overrides.
    function offered(form, key) {
      if (key !== 'liveProgress' && key !== 'longWaitProgress') return true
      const supports = field => Object.hasOwn(form.value ?? {}, field) && typeof form.value[field] === 'boolean'
      return supports('liveProgress') && (key === 'liveProgress' || supports('longWaitProgress'))
    }

    // A failed refresh retains a ready document. A decode failure can also
    // advance the form revision without replacing its old decoded values.
    function narrationInSync(form, mirror) {
      if (!canWrite(form) || !form.value || typeof form.value !== 'object' || Array.isArray(form.value)) return false
      if (!mirror) return true // Older hosts only expose the form controller.
      const doc = readSnapshot(mirror)
      if (doc.status !== 'ready' || doc.error != null || doc.view?.writable !== true) return false
      const rows = doc.view.namespaces
      const row = Array.isArray(rows) && rows.find(entry => entry?.ns === SETTINGS_NS)
      return Boolean(row && row.revision === form.revision && row.value && typeof row.value === 'object' &&
        !Array.isArray(row.value) && EDITABLE.every(key => sameSetting(form, row, key)))
    }

    // Only explain absent options on a verified form. A malformed value or a
    // stale snapshot during reconnect is not evidence of an older plugin.
    function missingProgressOption(form, mirror) {
      const value = form.value
      if (!value || Object.hasOwn(value, 'longWaitProgress') || form.error != null) return null
      if (!Object.hasOwn(value, 'enabled') || typeof value.enabled !== 'boolean' || !narrationInSync(form, mirror)) return null
      if (!Object.hasOwn(value, 'liveProgress')) return 'progressNotOffered'
      return offered(form, 'liveProgress') ? 'waitNotOffered' : null
    }

    // A reset removes a profile override, even when the resolved value stays
    // the same. Comparing the effective value alone cannot confirm a reset.
    function narrationConfirmed(form, mirror, ops) {
      if (!narrationInSync(form, mirror)) return false
      return ops.every(({ op, path: [key], value }) => offered(form, key) && (op === 'unset'
        ? !Object.hasOwn(form.user ?? {}, key)
        : Object.is(form.value[key], value)))
    }

    // Advance the draft's revision past our own reset, not past a concurrent
    // edit of a field that would be overwritten by the next Save.
    function draftAfterReset(edits, before, after, keys) {
      const next = reconcileDraft(edits, after, keys)
      if (!next) return null
      const changed = Object.keys(next.fields).some(key => !sameSetting(before, after, key))
      return changed ? { ...next, revision: edits.revision, base: edits.base } : next
    }

    /**
     * A numeric field's `min`/`max` are only HTML attributes, and the host
     * saves whatever number the patch carries, so the value is clamped here
     * too. An unparsable entry yields `undefined`, which leaves the field to
     * fall back to the schema default instead of writing NaN.
     */
    function parseBoundedNumber(raw, min, max) {
      if (typeof raw !== 'string' || !raw.trim()) return undefined
      const next = Math.trunc(Number(raw))
      if (!Number.isFinite(next)) return undefined
      const low = typeof min === 'number' ? min : next
      const high = typeof max === 'number' ? max : next
      return Math.min(high, Math.max(low, next))
    }

    /** Render a text/control row (an optional reset button follows the control). */
    function row(t, key, label, hint, control, reset) {
      return react.createElement(
        'div',
        { key, style: S.row },
        react.createElement(
          'div',
          { style: S.rowText },
          react.createElement('div', { style: S.label, 'aria-hidden': 'true' }, label),
          hint ? react.createElement('div', { style: S.hint }, hint) : null,
        ),
        react.createElement('div', { style: S.control }, control, reset ?? null),
      )
    }

    /** A one-field "reset" button (unset = fall back to the built-in default). */
    function resetButton(t, key, onReset, disabled) {
      return react.createElement(
        'button',
        {
          key: `reset-${key}`,
          type: 'button',
          title: t('resetField'),
          'aria-label': `${t('resetField')}: ${t(key)}`,
          style: disabled ? S.buttonDisabled : S.reset,
          disabled,
          onClick: () => onReset(key),
        },
        '↺',
      )
    }

    /** One checkbox row. */
    function toggleRow(t, draft, setField, key, label, hint, disabled, reset) {
      return row(
        t,
        key,
        label,
        hint,
        react.createElement('input', {
          type: 'checkbox',
          'aria-label': label,
          'aria-description': hint || undefined,
          checked: Boolean(draft[key]),
          disabled,
          style: S.check,
          onChange: (event) => setField(key, Boolean(event.currentTarget.checked)),
        }),
        reset,
      )
    }

    /** One select row. */
    function selectRow(t, draft, setField, key, label, hint, disabled, options, reset) {
      // A select without a matching option falls back to its first item, even
      // when disabled. Do not present that item as the current preference.
      const selected = options.some(([value]) => value === draft[key]) ? draft[key] : ''
      return row(
        t,
        key,
        label,
        hint,
        react.createElement(
          'select',
          {
            style: S.select,
            'aria-label': label,
            'aria-description': hint || undefined,
            value: selected,
            disabled,
            onChange: (event) => setField(key, event.currentTarget.value),
          },
          ...(selected === '' ? [react.createElement('option', { key: '', value: '', disabled: true }, '—')] : []),
          ...options.map(([value, text]) => react.createElement('option', { key: value, value }, text)),
        ),
        reset,
      )
    }

    /** One numeric row. */
    function numberRow(t, draft, setField, key, label, hint, disabled, min, max, reset) {
      return row(
        t,
        key,
        label,
        hint,
        react.createElement('input', {
          type: 'number',
          'aria-label': label,
          'aria-description': hint || undefined,
          min,
          max,
          step: 1,
          style: S.number,
          value: draft[key] ?? '',
          disabled,
          onChange: (event) => {
            setField(key, parseBoundedNumber(event.currentTarget.value, min, max))
          },
        }),
        reset,
      )
    }

    function canWrite(snapshot) {
      return snapshot.status === 'ready' && snapshot.writable === true && Number.isInteger(snapshot.revision)
    }

    // Only category keys cross the wire. Never display a raw tool name, path,
    // argument, result or message. A batch returning is not a successful task.
    const actions = new Map([
      ['read', 'actionRead'], ['find', 'actionFind'], ['web', 'actionWeb'],
      ['edit', 'actionEdit'], ['command', 'actionCommand'], ['delegate', 'actionDelegate'],
      ['inspect', 'actionInspect'], ['wait', 'actionWait'], ['document', 'actionDocument'],
      ['tasks', 'actionTasks'], ['other', 'actionOther'],
    ])

    function progressVisible(session, snapshot, batch, replying) {
      if (!session?.running || session.removed || (session.openState && session.openState !== 'open')) return false
      const config = snapshot?.value
      if (snapshot?.status !== 'ready' || config?.enabled !== true || config.liveProgress !== true) return false
      if (session.subagent && config.subagents === 'skip') return false
      if (!batch || replying || !Array.isArray(batch.categories) || !batch.categories.length) return false
      if (typeof batch.narrated !== 'boolean' || (batch.narrated && config.longWaitProgress !== true)) return false
      // Older projections omit the cancellation counter altogether.
      const { cancelled = 0 } = batch
      if (![batch.turn, batch.step, batch.startedAt, batch.done, batch.total, batch.turnTotal, batch.failed, cancelled]
        .every(n => Number.isSafeInteger(n) && n >= 0)) return false
      const grace = batch.graceStartedAt
      if (grace != null && (!Number.isSafeInteger(grace) || grace < 0 || grace > batch.startedAt)) return false
      if (!batch.total || batch.total > batch.turnTotal || batch.done > batch.total || batch.failed + cancelled > batch.done) return false
      // A partial cancellation may leave other tools running. Once all calls
      // settle, don't bring a narrated batch back while the turn drains.
      if (batch.narrated && cancelled > 0 && batch.done === batch.total) return false
      // Prompt exemptions are not display preferences. A single silent call
      // might take minutes even after the model introduced a previous batch.
      return true
    }

    function actionLabel(t, categories) {
      const [first, second] = categories.slice(0, 2).map(k => t(actions.get(k) ?? 'actionOther'))
      const pair = second ? t('actionPair').replace('{first}', first).replace('{second}', second) : first
      return categories.length > 2 ? t('actionMore').replace('{actions}', pair) : pair
    }

    // A missing or malformed optional summary must not hide the current batch.
    function previousLabel(t, batch) {
      const prior = batch.previous
      if (!prior || !Array.isArray(prior.categories) || !prior.categories.length ||
          ![prior.total, prior.failed, prior.cancelled].every(n => Number.isSafeInteger(n) && n >= 0) ||
          prior.total > batch.turnTotal - batch.total || prior.categories.length > prior.total ||
          prior.failed + prior.cancelled > prior.total) return ''
      return [
        t('progressPrevious').replace('{action}', actionLabel(t, prior.categories)).replace('{count}', String(prior.total)),
        prior.failed && t('progressFailed').replace('{count}', String(prior.failed)),
        prior.cancelled && t('progressCancelled').replace('{count}', String(prior.cancelled)),
      ].filter(Boolean).join(' · ')
    }

    // Only replace the generic count for a partially returned, mixed batch.
    // Old or inconsistent projections must still show the ordinary progress.
    function pendingKindLabels(t, { categories, pendingCounts, done, total }) {
      if (!done || done >= total || categories.length < 2 || categories.length > actions.size ||
          !Array.isArray(pendingCounts) || pendingCounts.length !== categories.length ||
          new Set(categories).size !== categories.length) return []
      const items = []
      let remaining = total - done, settled = 0, rest = 0
      for (let i = 0; i < categories.length; i++) {
        const kind = categories[i], count = pendingCounts[i]
        if (!actions.has(kind) || !Number.isSafeInteger(count) || count < 0 || count > remaining) return []
        remaining -= count
        if (!count) settled++
        else if (items.length === 2) rest += count
        else {
          const label = t(kind === 'other' ? 'progressPendingOther' : actions.get(kind))
          items.push(t('progressPendingItem').replace('{action}', label).replace('{count}', String(count)))
        }
      }
      if (remaining || settled > done) return []
      if (rest) items.push(t('progressPendingRest').replace('{count}', String(rest)))
      return items
    }

    function progressLabels(t, batch) {
      const pending = batch.total - batch.done
      const pendingKinds = pendingKindLabels(t, batch)
      return {
        previous: previousLabel(t, batch),
        action: actionLabel(t, batch.categories),
        pendingKinds,
        count: t('progressCount').replace('{done}', String(batch.done)).replace('{total}', String(batch.total)),
        phase: batch.done === 0 && !batch.narrated
          ? t(batch.total === 1 ? 'progressRequestedOne' : 'progressRequested').replace('{total}', String(batch.total))
          : pending > 0 && !pendingKinds.length ? t('progressPending').replace('{count}', String(pending)) : '',
        failed: batch.failed ? t('progressFailed').replace('{count}', String(batch.failed)) : '',
        cancelled: batch.cancelled ? t('progressCancelled').replace('{count}', String(batch.cancelled)) : '',
        turn: batch.turnTotal > batch.total ? t('progressTurn').replace('{count}', String(batch.turnTotal)) : '',
        waiting: batch.done === batch.total && !batch.cancelled ? t('progressWaiting') : '',
      }
    }

    const REVEAL_MS = 500
    const LONG_WAIT_MS = 30_000
    const ELAPSED_AFTER_MS = 10000
    const ELAPSED_STEP_MS = 5000
    const MAX_PROGRESS_CLOCKS = 64
    const progressNow = () => Math.floor(globalThis.performance?.now?.() ?? Date.now())
    const batchAge = start => Math.max(0, progressNow() - start)

    // A wall-clock jump between the host event and the first paint would
    // otherwise skip the whole reveal window (or invent elapsed minutes).
    function desktopStart(startedAt, now) {
      const wall = Date.now()
      const origin = globalThis.performance?.timeOrigin
      if (!Number.isFinite(origin) || startedAt > wall || Math.abs(wall - (origin + now)) >= REVEAL_MS) return null
      return now - (wall - startedAt)
    }

    // Seed once, then use the browser's monotonic clock even after a remount.
    // The connection has no clock offset: a remote timestamp identifies a
    // batch but can't tell us how long it ran before this page saw it.
    function progressClocks(local) {
      const recent = new Map()
      return {
        read(id, { turn, step, startedAt, graceStartedAt }) {
          const prev = recent.get(id)
          const sameTurn = prev?.turn === turn
          const sameBatch = sameTurn && prev.step === step && prev.startedAt === startedAt
          if (sameBatch && prev.graceStartedAt === graceStartedAt) return prev
          const now = progressNow()
          const exact = !sameBatch && local ? desktopStart(startedAt, now) : null
          const observed = sameBatch ? prev.observed : exact === null
          const start = sameBatch ? prev.start : exact ?? now
          // Only the grace window spans multiple quiet batches. The difference
          // of two Host timestamps is useful even when the clocks disagree.
          const grace = sameTurn && graceStartedAt != null && prev.graceStartedAt === graceStartedAt
            ? prev.grace : start - (startedAt - (graceStartedAt ?? startedAt))
          return { turn, step, startedAt, graceStartedAt, observed, start, grace }
        },
        remember(id, clock) {
          recent.delete(id)
          if (clock) recent.set(id, clock)
          if (recent.size > MAX_PROGRESS_CLOCKS) recent.delete(recent.keys().next().value)
        },
      }
    }

    function BatchElapsed({ start, observed, t }) {
      const [seconds, setSeconds] = react.useState(() => Math.floor(batchAge(start) / 1000))
      react.useEffect(() => {
        // Align to batch time, not mount time. One wake-up at 10s, then
        // every 5s. Delayed background tabs skip missed ticks, never replay them.
        let timer
        function tick() {
          const ms = batchAge(start)
          setSeconds(Math.floor(ms / 1000))
          const delay = ms < ELAPSED_AFTER_MS ? ELAPSED_AFTER_MS - ms : ELAPSED_STEP_MS - ms % ELAPSED_STEP_MS
          timer = setTimeout(tick, delay)
        }
        tick()
        return () => clearTimeout(timer)
      }, [start])
      // Keep a timer out of the live region: announce progress, not every tick.
      return seconds < ELAPSED_AFTER_MS / 1000 ? null : react.createElement('span', { 'aria-live': 'off' },
        t(observed ? 'progressObserved' : 'progressElapsed').replace('{seconds}', String(seconds)))
    }

    // Silent batches share one grace window. A narrated batch always gets its
    // own full wait: its null graceStartedAt does NOT mean an immediate error.
    function ToolProgress({ t, batch, clock, narrow }) {
      const delay = batch.narrated ? LONG_WAIT_MS : REVEAL_MS
      const [firstStart] = react.useState(() => batch.narrated ? clock.start : clock.grace)
      const immediate = !batch.narrated && (batch.failed > 0 || batch.graceStartedAt === null)
      const [ready, setReady] = react.useState(() => immediate || batchAge(firstStart) >= delay)
      react.useEffect(() => {
        if (ready) return
        const remaining = delay - batchAge(firstStart)
        if (immediate || remaining <= 0) {
          setReady(true)
          return
        }
        const timer = setTimeout(() => setReady(true), remaining)
        return () => clearTimeout(timer)
      }, [ready, firstStart, immediate, delay])
      if (!ready && !immediate) return null
      const labels = progressLabels(t, batch)
      const action = labels.previous ? t('progressCurrent').replace('{action}', labels.action) : labels.action
      return react.createElement('div', { style: S.progress, role: 'group', 'aria-label': t('progressTitle') },
        // Keep the previous result readable without re-announcing it every
        // time another call in the current batch returns.
        narrow ? null : react.createElement('span', null, `${t('progressTitle')} ·`),
        labels.previous ? react.createElement('span', null, `${labels.previous} →`) : null,
        react.createElement('span', { role: 'status', 'aria-atomic': true },
          labels.pendingKinds.length ? null : react.createElement('span', { style: S.progressAction }, `${action} · `),
          batch.done === 0 ? labels.phase : labels.count,
          labels.failed ? react.createElement('span', { style: S.progressFailure }, ` · ${labels.failed}`) : null,
          labels.cancelled ? ` · ${labels.cancelled}` : null,
          batch.done > 0 && labels.phase ? ` · ${labels.phase}` : null,
          labels.pendingKinds.length ? react.createElement('span', { style: S.progressAction },
            ` · ${t('progressPendingTitle')}`,
            ...labels.pendingKinds.map((item, index) => react.createElement('span', { key: index, style: S.progressItem },
              item, index + 1 < labels.pendingKinds.length ? t('progressPendingSeparator') : null)),
          ) : null,
          labels.waiting ? ` · ${labels.waiting}` : null,
        ),
        batch.done < batch.total && !narrow ? react.createElement('progress', {
          style: S.progressMeter, max: batch.total, value: batch.done, 'aria-label': labels.count,
        }) : null,
        !narrow && labels.turn ? react.createElement('span', null, labels.turn) : null,
        !narrow && react.createElement(BatchElapsed, { key: `${batch.turn}:${batch.step}:${batch.startedAt}`, t,
          start: clock.start, observed: clock.observed }),
      )
    }

    // Mirror the Host's short fillers in progress.js. A stream can stop at
    // any character, including "正在" or "OK, work". Only the unfinished
    // clause can still grow into filler; "No." must not wait for "Now".
    const acknowledgements = ['好的', '好', '收到', '明白了', '明白', '可以', 'okay', 'ok', 'sure', 'got it', 'understood']
    const transitions = [
      '继续', '我继续', '继续处理', '我继续处理', '我会继续', '我会继续处理', '我来处理', '现在处理下一部分',
      '处理中', '正在处理', '正在处理中', '我正在处理', '我正在处理中', '我还在处理', '我还在处理中', '正在进行中',
      ...['稍候', '稍候片刻', '稍等', '稍等下', '稍等一下', '稍等片刻', '稍等一会', '稍等一会儿'].flatMap(s => [s, `请${s}`, `请您${s}`]),
      'next', 'continuing', 'i will continue', 'now the next part', 'on it', 'working on it', 'i am working on it',
      'still working on it', 'i am still working on it', 'im working on it', 'im still working on it', 'please wait',
      ...['one moment', 'just a moment', 'hold on', 'please hold on', 'please wait a moment'].flatMap(s => [s, `${s} please`]),
    ]

    const SHORT_NOTE_LIMIT = 128
    const word = /[\p{L}\p{N}]/u

    function isWait(token, open, wordEnded) {
      if (!token) return true
      // “No” could become “Now”, but “No\n” and “**No**” cannot. A whole
      // word may still start a multi-word wait, as in “**Please** wait”.
      const suffix = wordEnded ? ' ' : ''
      if (open && acknowledgements.some(ack => ack.startsWith(token + suffix))) return true
      const rest = token.replace(/^(?:好的?|收到|明白了?|可以|(?:ok(?:ay)?|sure|got it|understood)\b) */u, '')
        .replace(/^(?:我?正在处理中?|处理中|我还在处理中?|正在进行中)(?=[请稍])/u, '')
      return rest === '' || transitions.some(item => item === rest || (open && item.startsWith(rest + suffix)))
    }

    function isWaitClause(part, open, wordEnded) {
      const words = part.replace(/[^\p{L}\p{N}\n]+/gu, ' ').trim().replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu, '$1')
      if (!words.includes('\n')) return isWait(words, open, wordEnded)
      // As on the host, try a break between waits before joining lines.
      // Only the final span of the unfinished clause can be a prefix.
      const lines = words.split(/ *\n */u).filter(Boolean)
      const complete = [true]
      for (let end = 1; end <= lines.length; end++) {
        let span = ''
        for (let i = end - 1; i >= 0; i--) {
          const join = !span || (/\p{Script=Han}$/u.test(lines[i]) && /^\p{Script=Han}/u.test(span))
          span = lines[i] + (join ? '' : ' ') + span
          if (complete[i] && isWait(span, open && end === lines.length, wordEnded)) {
            complete[end] = true
            break
          }
        }
      }
      return complete[lines.length] === true
    }

    function hasProse(text, streaming) {
      if (!word.test(text)) return false
      const plain = text.normalize('NFKC').toLowerCase().replace(/\r\n?/gu, '\n').replace(/[^\S\n]+/gu, ' ')
      if (/(?:`|^ *~~~)[\s\S]*[\p{L}\p{N}]|[a-z0-9][_*]+[a-z0-9]/mu.test(plain)) return true
      const wordEnded = /[a-z][ *_\n]+$/u.test(plain)
      // A new list item or quote is not a soft wrap. Wait for the space
      // after a bullet, so a streaming “*on*” can still complete “Hold on”.
      const normalized = plain.replace(/\n *(?:>|[*+-] )/gu, '\n\n').replace(/[*_]+/gu, '')
        .replace(/\bi['’]m\b/gu, 'i am').replace(/\bi['’]ll\b/gu, 'i will')
        .replace(/\b(moment|on) *, *(?:\n *)?(?=please\b)/gu, '$1\n')
      const clauses = (streaming ? normalized.replace(/\bi['’]l?$/u, 'i') : normalized).split(/[\p{P}]+|\n(?: *\n)+/u)
      return clauses.some((part, index) => !isWaitClause(part, streaming && index === clauses.length - 1, wordEnded))
    }

    function hasLiveProse(blocks) {
      if (!Array.isArray(blocks)) return false
      let text = '', lastUnit = ''
      for (const block of blocks) {
        if (block?.kind === 'tool-call') {
          if (hasProse(text, false)) return true
          text = lastUnit = ''
          continue
        }
        if (block?.kind !== 'text') continue
        const value = block.text
        if (typeof value !== 'string' || !value) continue
        const part = text ? value : value.trimStart()
        const room = SHORT_NOTE_LIMIT - text.length
        // Only short text can be filler. One extra character remembers an
        // overflow of spaces or punctuation without joining the whole reply.
        if (part.length > room) {
          const body = part.trimEnd()
          // A supplementary letter/digit may straddle the chunk boundary
          // even after the fixed buffer has filled up with punctuation.
          if (body && body.length > room && (word.test(text) || word.test(body) || word.test(lastUnit + body[0]))) return true
        }
        lastUnit = value.at(-1)
        text += part.slice(0, room + 1)
      }
      return hasProse(text, true)
    }

    // The current step is a small, indexed lookup. Do not scan the transcript:
    // a withdrawn attempt can still have a node, but its visibility is hidden.
    function hasLiveReply(chat, batch) {
      if (batch && typeof chat?.timeline?.turns?.get === 'function' && typeof chat.locations?.getStep === 'function' &&
          typeof chat.nodes?.get === 'function') {
        const turn = chat.timeline.turns.get(batch.turn)
        const step = Array.isArray(turn?.steps) ? turn.steps.at(-1) : null
        if (!Number.isSafeInteger(step?.step) || step.step <= batch.step || turn.status === 'closed' || step.status === 'closed') return false
        const keys = chat.locations.getStep(batch.turn, step.step)
        return Array.isArray(keys) && keys.some(key => {
          const node = chat.nodes.get(key)
          if (node?.kind !== 'assistant-step' || node.visibility !== 'visible') return false
          const data = node.data
          return data?.status === 'running' && data.turn === batch.turn && data.step === step.step && hasLiveProse(data.blocks)
        })
      }
      const partial = chat?.legacy?.partial
      if (batch && (partial?.turn !== batch.turn || !Number.isSafeInteger(partial?.step) || partial.step <= batch.step)) return false
      return hasLiveProse(partial?.blocks)
    }

    // Hook availability varies between host versions. Mount this child only
    // when all hooks exist; a new session always gets a fresh hook lifetime.
    function ProgressDock({ session, useProjection, useChat, useMobile, scope, t }) {
      const batch = useProjection(PROGRESS_KEY)
      const snapshot = react.useSyncExternalStore(scope.subscribe, scope.getSnapshot)
      // Keep the hook unconditional, but skip even the timeline lookup on
      // every streaming update when this batch cannot display a strip.
      const eligible = progressVisible(session, snapshot, batch, false)
      const replying = useChat(chat => eligible && hasLiveReply(chat, batch))
      const narrow = useMobile()
      const id = session.sessionId
      const clock = eligible && !replying ? scope.clocks.read(id, batch) : null
      // Don't record speculative renders. Retain only timings, never tools,
      // messages, subscriptions or timer handles, across a session switch.
      react.useEffect(() => {
        if (clock || batch === null) scope.clocks.remember(id, clock)
      }, [scope, id, clock, batch === null])
      if (!clock) return null
      const key = batch.narrated ? `long:${batch.turn}:${batch.step}:${batch.startedAt}` : `quiet:${batch.turn}`
      return react.createElement(ToolProgress, { key, t, batch, clock, narrow })
    }

    /** Write one field through whichever controller API the host exposes. */
    async function setThroughScope(t, scope, key, value) {
      const current = readSnapshot(scope)
      if (!canWrite(current)) throw new Error(t('writeRejected'))
      if (current.value?.[key] === value) return true
      if (typeof scope.set === 'function') return writeThrough(t, () => scope.set(key, value))
      return writeThrough(t, () => scope.mutate([{ op: 'set', path: [key], value }], current.revision))
    }

    /**
     * The settings controller reports an accepted write with `true` and a
     * rejected one with `false` — a rejected save is **not** a throw, so every
     * caller has to look at the return value or it reports success for a write
     * the host refused (read-only profile, stale mirror, rejected field).
     */
    const writeThrough = async (t, run) => {
      const accepted = await run()
      if (accepted === false) throw new Error(t('writeRejected'))
      return accepted
    }

    // The shared settings mirror carries the writable schema, not just the
    // user's overrides. An unset field can be supported, and a ref can be 0.
    // A failed refresh keeps the old document, even across a reconnect.
    function readDisplay(scope, mirror) {
      const form = readSnapshot(scope)
      const doc = readSnapshot(mirror)
      const unverified = { status: 'unverified' }
      if (doc.error != null) return unverified
      if (form.status !== 'ready') return form
      const rows = doc.view?.namespaces
      const row = Array.isArray(rows) && rows.find(item => item?.ns === CHAT_SETTINGS_NS)
      if (doc.status !== 'ready' || !form.value || typeof form.value !== 'object' || Array.isArray(form.value) ||
          !row || !Number.isSafeInteger(form.revision) ||
          row.revision !== form.revision) return unverified
      const schema = row.schema
      if (!Number.isSafeInteger(schema?.uid) || !schema.refs || !Object.hasOwn(schema.refs, schema.uid)) return unverified
      const root = schema.refs[schema.uid]
      const dict = root?.dict
      if (root?.type !== 'object' || !dict || typeof dict !== 'object' || Array.isArray(dict)) return unverified
      const fields = Object.hasOwn(dict, 'foldedReplies') ? DISPLAY_FIELDS : STEP_FIELDS
      if (!fields.every(key => Object.hasOwn(dict, key) && Number.isSafeInteger(dict[key]) &&
          Object.hasOwn(schema.refs, dict[key]) && typeof schema.refs[dict[key]]?.type === 'string')) return unverified
      return { ...form, fields, writable: form.writable === true && doc.view.writable === true }
    }

    // The old Host rejects an entire mutation if even one path is unknown.
    // Never send a speculative third field, retry a rejection or reset other
    // chat preferences such as linkOpening and performanceUsage.
    function displayOps(fields, preset) {
      return fields.map(key => preset
        ? { op: 'set', path: [key], value: preset[key] }
        : { op: 'unset', path: [key] })
    }

    function displayChoices(snapshot) {
      if (!canWrite(snapshot)) return []
      // Keep existing IDs for modern Hosts. Pin the two-field choices to the
      // scope shown in the popup so an old pick cannot change a third setting.
      const steps = snapshot.fields === STEP_FIELDS
      return [
        { id: steps ? 'display-default:steps' : 'display-default', preset: COLLAPSE,
          label: steps ? 'commandDisplaySteps' : 'commandDisplayDefault' },
        { id: steps ? 'display-visible:steps' : 'display-visible', preset: EXPAND, label: 'commandDisplayVisible' },
      ]
    }

    /** Rows for the `/narration` command: detail, on/off, prompt and display presets. */
    function commandOptions(t, scope, chatScope, chatMirror) {
      const snapshot = readSnapshot(scope)
      const current = snapshot.value ?? {}
      const style = current.style ?? DEFAULTS.style
      const enabled = current.enabled !== false
      const styleGroup = { name: 'style', label: t('commandGroupStyle') }
      const rows = [
        ['style:concise', 'styleConcise'],
        ['style:standard', 'styleStandard'],
        ['style:verbose', 'styleVerbose'],
      ].map(([id, key]) => {
        const value = id.slice('style:'.length)
        // `active` alone marks the current row — the list renders its own
        // check mark, so a hand-written ✓ would show twice.
        return {
          id,
          label: t(key),
          group: styleGroup,
          ...(style === value ? { active: true } : {}),
        }
      })
      rows.push({
        // Bind the action shown at menu open, not the inverse of a later
        // snapshot that another window may already have changed.
        id: enabled ? 'enabled:off' : 'enabled:on',
        label: enabled ? t('commandTurnOff') : t('commandTurnOn'),
        group: { name: 'switch', label: t('commandGroupSwitch') },
      })
      if (canWrite(snapshot)) {
        for (const { language, label } of FIXED_PROMPTS) {
          const id = `fixed:${language}`
          rows.push({ id, label: t(label), detail: id, group: { name: 'fixed', label: t('fixedTitle') },
            ...(fixedPromptDraft(null, snapshot, language) === null ? { active: true } : {}) })
        }
      }
      const chat = readDisplay(chatScope, chatMirror)
      const shown = chatDisplay(chat)
      for (const { id, label, preset } of displayChoices(chat)) {
        rows.push({ id, label: t(label), group: { name: 'display', label: t('commandGroupDisplay') },
          ...(chat.fields.every(key => shown[key] === preset[key]) ? { active: true } : {}) })
      }
      return rows
    }

    /** Apply one `/narration` pick through the settings controllers. */
    async function commandSelect(option, scope, chatScope, chatMirror, t) {
      const id = option && typeof option.id === 'string' ? option.id : ''
      if (id.startsWith('style:')) {
        const style = id.slice('style:'.length)
        if (!Object.hasOwn(STYLE_BUDGET, style)) throw new Error(t('writeRejected'))
        await setThroughScope(t, scope, 'style', style)
        return
      }
      if (id === 'enabled:off' || id === 'enabled:on') {
        await setThroughScope(t, scope, 'enabled', id === 'enabled:on')
        return
      }
      if (id.startsWith('fixed:')) {
        const pick = FIXED_PROMPTS.find(p => id === `fixed:${p.language}`)
        const current = readSnapshot(scope)
        if (!pick || !canWrite(current)) throw new Error(t('writeRejected'))
        const ops = draftOps(fixedPromptDraft(null, current, pick.language))
        if (ops.length) await writeThrough(t, () => scope.mutate(ops, current.revision))
        return
      }
      if (!id.startsWith('display-')) return
      const current = readDisplay(chatScope, chatMirror)
      const pick = displayChoices(current).find(choice => choice.id === id)
      if (!pick) throw new Error(t('commandDisplayUnavailable'))
      await writeThrough(t, () => chatScope.mutate(displayOps(current.fields, pick.preset), current.revision))
    }

    /** The page's summary line in the row list. */
    function summaryLine(props) {
      return (props.t ?? props.locale?.bind?.(LOCALE_NS) ?? ((key) => key))('description')
    }

    /** Small outline icon used by the sidebar entry. */
    function SidebarIcon(props) {
      const size = props?.size ?? 16
      return react.createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          'aria-hidden': 'true',
        },
        react.createElement('path', { d: 'M3 2.5h7l3 3v8H3z' }),
        react.createElement('path', { d: 'M6 7.5h4M6 10.5h4' }),
      )
    }

    // Compare precedence, not strings (1.10 > 1.9; rc.10 > rc.2). Build
    // metadata has no precedence. Invalid replies never suggest an update.
    function parseVersion(value) {
      if (typeof value !== 'string' || value.length > 256) return null
      const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
      if (!match) return null
      const pre = match[4]?.split('.') ?? []
      if (pre.some(id => /^0\d+$/.test(id))) return null
      return { core: match.slice(1, 4), pre }
    }

    function compareIds(a, b) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] === b[i]) continue
        const x = /^\d+$/.test(a[i]), y = /^\d+$/.test(b[i])
        if (x !== y) return x ? -1 : 1
        if (x && a[i].length !== b[i].length) return a[i].length - b[i].length
        return a[i] < b[i] ? -1 : 1
      }
      return a.length - b.length
    }

    function compareVersions(a, b) {
      return compareIds(a.core, b.core) || Number(!a.pre.length) - Number(!b.pre.length) || compareIds(a.pre, b.pre)
    }

    function versionInfo(payload, client = PLUGIN_VERSION) {
      const installed = parseVersion(payload?.version)
      if (!installed || payload?.ok !== true) return { kind: 'versionInvalid' }
      if (payload.version !== client) return { kind: 'versionMismatch', version: payload.version }
      const files = parseVersion(payload.fileVersion)
      if (files && payload.fileVersion !== payload.version) {
        const kind = compareVersions(files, installed) > 0 ? 'versionFilesNewer' : 'versionFilesDiffer'
        return { kind, version: payload.version, fileVersion: payload.fileVersion }
      }
      if (payload.error || payload.errorCode) {
        switch (payload.errorCode) {
          case 'timeout': return { kind: 'versionTimeout' }
          case 'service': return { kind: 'versionService' }
          case 'limited': return { kind: 'versionLimited' }
          case 'invalid': return { kind: 'versionInvalid' }
          default: return { kind: 'failed' }
        }
      }
      const latest = parseVersion(payload.latest)
      if (!latest) return { kind: 'versionInvalid' }
      const difference = compareVersions(installed, latest)
      return { kind: difference > 0 ? 'versionAhead' : difference < 0 ? 'versionUpdate' : 'versionLatest', version: payload.latest }
    }

    // One request per page, independent of the selected settings tab. Closing
    // the page must also invalidate late completions from transports that ignore abort.
    function createVersionCheck(publish, request = (...args) => fetch(...args)) {
      let pending = null
      function close() {
        if (!pending) return
        const check = pending
        pending = null
        clearTimeout(check.timer)
        check.controller.abort()
      }
      async function run() {
        if (pending) return
        const controller = new AbortController()
        const check = { controller, timer: setTimeout(() => {
          if (pending !== check) return
          close()
          publish({ kind: 'versionTimeout' })
        }, 10_000) }
        pending = check
        publish({ kind: 'checking' })
        let result
        try {
          const url = `/dsh-interim-narration/meta?refresh=1&clientVersion=${encodeURIComponent(PLUGIN_VERSION)}&checkFiles=1`
          const response = await request(url, { signal: controller.signal, headers: { accept: 'application/json' } })
          if (pending !== check) return
          result = response.ok ? versionInfo(await response.json()) : { kind: 'versionHostUnavailable' }
        } catch (error) {
          result = { kind: error?.name === 'SyntaxError' ? 'versionInvalid' : 'versionHostUnavailable' }
        } finally {
          clearTimeout(check.timer)
        }
        if (pending !== check) return
        pending = null
        publish(result)
      }
      return { run, close }
    }

    function foldAllowed(status, action) {
      if (status?.ok !== true) return false
      if (action === 'apply') return status.state === 'original' && status.canApply === true && status.canRevert === false
      return action === 'revert' && status.state === 'patched' && status.canRevert === true && status.canApply === false
    }

    // Only a visible tab owns a read. A mutation, in contrast, owns the lock
    // until its response arrives, even across a quick tab switch. Never retry it.
    function createFoldControl(publish, request = (...args) => fetch(...args)) {
      let visible = false, writing = false, reading = null, current = null
      function show(kind, status = null, message = '') {
        current = status
        if (visible) publish({ kind, status, message })
      }
      async function refresh() {
        if (!visible || writing) return
        reading?.abort()
        const controller = reading = new AbortController()
        const timer = setTimeout(() => controller.abort(), 20_000)
        show('loading')
        try {
          const response = await request(FOLD_PATCH_ROUTE, { signal: controller.signal, headers: { accept: 'application/json' } })
          const data = await response.json()
          if (!response.ok || data?.ok !== true || typeof data.state !== 'string' || controller.signal.aborted) throw new Error()
          if (reading === controller) show('ready', data)
        } catch {
          if (reading === controller) show('unavailable')
        } finally {
          clearTimeout(timer)
          if (reading === controller) reading = null
        }
      }
      async function change(action) {
        if (!visible || reading || writing || !foldAllowed(current, action)) return
        writing = true
        show('saving')
        try {
          const response = await request(FOLD_PATCH_ROUTE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            signal: AbortSignal.timeout(95_000), body: JSON.stringify({ action }),
          })
          const data = await response.json()
          if (!response.ok && data?.ok === false && data.error) show('error', null, String(data.error))
          else if (!response.ok || data?.action !== action || !foldAllowed(data, action === 'apply' ? 'revert' : 'apply')) show('unconfirmed')
          else show(action === 'apply' ? 'saved' : 'reverted', data)
        } catch {
          show('unconfirmed')
        } finally { writing = false }
      }
      return {
        open() { visible = true; if (writing) return show('saving'); return refresh() },
        close() { visible = false; reading?.abort(); reading = null; current = null },
        refresh, change,
      }
    }

    // ui-chat resolves an unset work-step mode per client. These are display
    // values only. Reset still sends unset, never a client-specific override.
    function chatDisplay(snapshot) {
      if (snapshot.status !== 'ready' || !snapshot.value) return {}
      const { transcriptView, collapseTiming, foldedReplies } = snapshot.value
      const defaultMode = 'dshDesktop' in globalThis ? 'standard' : 'detailed'
      return {
        transcriptView: transcriptView === 'normal' || transcriptView === 'expanded'
          ? 'detailed' : transcriptView ?? defaultMode,
        collapseTiming: collapseTiming ?? 'completion',
        ...(snapshot.fields === DISPLAY_FIELDS ? { foldedReplies: foldedReplies ?? 'all' } : {}),
      }
    }

    /** The settings page itself. */
    function NarrationSettingsPage(props) {
      const t = props.t ?? ((key) => key)
      const surface = props.surface
      const scope = props.scope
      const [snapshot, setSnapshot] = react.useState(() => readSnapshot(scope))
      const [edits, setEdits] = react.useState(null)
      const [status, setStatus] = react.useState(null)
      const narrationSaving = react.useRef(false)
      const [activeTab, setActiveTab] = react.useState('basic')
      const [silentSteps, setSilentSteps] = react.useState(0)
      // Installed version is compiled in; the npm comparison runs on demand.
      const [updateState, setUpdateState] = react.useState({ kind: 'idle' })
      const [versionCheck] = react.useState(() => createVersionCheck(setUpdateState))
      react.useEffect(() => versionCheck.close, [versionCheck])

      // Chat display settings are a second, independent namespace. This block
      // only exists because the narration is useless if the process is folded
      // away; it still writes only when the user clicks a control.
      const chatScope = props.chatScope ?? null
      const chatMirror = props.chatMirror
      const [chatSnapshot, setChatSnapshot] = react.useState(() => readDisplay(chatScope, chatMirror))
      const [chatStatus, setChatStatus] = react.useState(null)
      const chatSaving = react.useRef(false)

      // Local ui-chat fold patch: the host half owns the file operation, this
      // page only reads the status and asks for apply/revert.
      const [foldNotice, setFoldNotice] = react.useState({ kind: 'idle' })
      const [foldControl] = react.useState(() => createFoldControl(setFoldNotice))
      const foldStatus = foldNotice.status

      // Follow the shared settings mirror so a save from another tab/page shows up.
      react.useEffect(() => {
        let dispose
        const sync = () => setSnapshot(readSnapshot(scope))
        sync()
        try {
          if (scope && typeof scope.subscribe === 'function') dispose = scope.subscribe(sync)
        } catch {
          // A non-subscribable scope still renders (and saves through mutate).
        }
        return () => {
          try {
            if (typeof dispose === 'function') dispose()
          } catch {
            // ignore disposal races
          }
        }
      }, [scope])

      // A schema-only change or a failed reconnect need not change the form
      // value. Observe both existing stores without starting another RPC.
      react.useEffect(() => {
        const off = []
        const sync = () => setChatSnapshot(readDisplay(chatScope, chatMirror))
        for (const store of [chatScope, chatMirror]) {
          try {
            const dispose = store?.subscribe?.(sync)
            if (typeof dispose === 'function') off.push(dispose)
          } catch { /* A partial settings service is still safe to read. */ }
        }
        sync()
        return () => {
          for (const dispose of off) {
            try { dispose() } catch { /* The owner may already have gone away. */ }
          }
        }
      }, [chatScope, chatMirror])

      // Read the status on opening the patch tab, not on every settings visit.
      react.useEffect(() => {
        if (activeTab !== 'interjection') return
        void foldControl.open()
        return foldControl.close
      }, [activeTab, foldControl])

      const server = { ...DEFAULTS, ...snapshot.value }
      const draft = { ...server, ...edits?.fields }
      const dirty = edits !== null
      const unsupported = Object.keys(edits?.fields ?? {}).filter(key => !offered(snapshot, key))
      const conflict = dirty && status?.kind !== 'saving' && (unsupported.length > 0 || edits.revision !== snapshot.revision ||
        Object.keys(edits.fields).some(key => !sameSetting(edits.base, snapshot, key)))

      const setField = (key, value) => {
        if (narrationSaving.current) return
        setStatus(null)
        setEdits((previous) => editDraft(previous, snapshot, key, value))
      }

      // `loading` counts as not-ready: editing then would let the save run
      // against a snapshot whose revision the mirror has not filled in yet.
      const disabled = !canWrite(snapshot) || status?.kind === 'saving'
      const formNotice = (state, missing) => {
        if (canWrite(state)) return null
        const key = state.status === 'loading' ? 'loading' : state.status === 'ready' ? 'readOnly' : missing
        return react.createElement('div', { style: S.note, role: 'status' }, t(key))
      }

      const chatValue = chatDisplay(chatSnapshot)
      const chatDisabled = !canWrite(chatSnapshot) || chatStatus?.kind === 'saving'
      const supportsReplies = chatSnapshot.fields === DISPLAY_FIELDS
      const chatSaved = chatStatus?.kind === 'saved' && canWrite(chatSnapshot) &&
        chatStatus.fields === chatSnapshot.fields && chatStatus.revision === chatSnapshot.revision
      const viewLabels = {
        compact: t('viewCompact'),
        standard: t('viewStandard'),
        detailed: t('viewDetailed'),
        verbose: t('viewVerbose'),
      }
      const collapseLabels = {
        completion: t('collapseCompletion'),
        'next-input': t('collapseNextInput'),
      }
      const replyLabels = {
        all: t('repliesAll'),
        final: t('repliesFinal'),
      }
      const labelOf = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : '—'
      const currentChat = chatValue.transcriptView === undefined ? null : `${t('visibilityCurrent')}: ${[
        labelOf(viewLabels, chatValue.transcriptView), labelOf(collapseLabels, chatValue.collapseTiming),
        ...(supportsReplies ? [labelOf(replyLabels, chatValue.foldedReplies)] : []),
      ].join(' · ')}`

      // Do not broaden an older reset or silently narrow a newer preset after
      // reconnecting. A revision alone can be identical across different Hosts.
      const commitChat = async (ops, success = 'visibilitySaved') => {
        if (chatDisabled || chatSaving.current) return
        const current = readDisplay(chatScope, chatMirror)
        if (!canWrite(current) || current.fields !== chatSnapshot.fields || current.revision !== chatSnapshot.revision) {
          setChatStatus({ kind: 'error', message: 'visibilityUnverified' })
          return
        }
        // A second click may arrive before React commits the disabled state.
        chatSaving.current = true
        setChatStatus({ kind: 'saving' })
        try {
          const accepted = await chatScope.mutate(ops, current.revision)
          if (accepted === false) {
            setChatStatus({ kind: 'error', message: 'writeRejected' })
            return
          }
          // An accepted write may be superseded in the shared queue. Only
          // claim success for the values the settings mirror actually shows.
          const after = readDisplay(chatScope, chatMirror)
          const shown = chatDisplay(after)
          if (!canWrite(after) || after.fields !== current.fields || !ops.every(({ op, path: [key], value }) =>
            op === 'unset' ? !Object.hasOwn(after.user ?? {}, key) : shown[key] === value)) {
            setChatStatus({ kind: 'error', message: 'visibilityUnconfirmed' })
            return
          }
          setChatStatus({ kind: 'saved', success, fields: after.fields, revision: after.revision })
        } catch {
          setChatStatus({ kind: 'error', message: 'visibilityUnconfirmed' })
        } finally {
          chatSaving.current = false
        }
      }

      const setVisibility = (key, value) => {
        if (chatDisabled) return
        if (chatValue[key] === value) return
        return commitChat([{ op: 'set', path: [key], value }])
      }

      const applyDisplayPreset = preset => {
        if (!chatDisabled) return commitChat(displayOps(chatSnapshot.fields, preset), 'visibilityPreset')
      }

      const commitNarration = async (ops, resetKeys) => {
        if (disabled || conflict || !ops.length || narrationSaving.current) return
        const before = readSnapshot(scope)
        // Save and all resets share one synchronous guard. React may not yet
        // have disabled the controls when a second click arrives.
        narrationSaving.current = true
        setStatus({ kind: 'saving' })
        try {
          const synced = narrationInSync(before, chatMirror)
          if (!synced || ops.some(op => !offered(before, op.path[0])) || before.revision !== (edits?.revision ?? snapshot.revision) ||
              !EDITABLE.every(key => sameSetting(before, snapshot, key))) {
            // A read may recover a stale document, but must not implicitly
            // authorize a write against values the user hasn't reviewed.
            if (!synced && typeof chatMirror?.ensure === 'function') {
              try { await chatMirror.ensure({ refresh: true }) } catch { /* no write attempted */ }
            }
            setSnapshot(readSnapshot(scope))
            setStatus({ kind: 'error', message: 'narrationChanged' })
            return
          }
          const accepted = await scope.mutate(ops, before.revision)
          if (accepted === false) {
            setSnapshot(readSnapshot(scope))
            setStatus({ kind: 'error', message: 'writeRejected' })
            return
          }
          // Only the latest queued operation publishes its answer. Recheck
          // once via the shared describe mirror, never by repeating a write.
          let after = readSnapshot(scope)
          if (!narrationConfirmed(after, chatMirror, ops) && typeof chatMirror?.ensure === 'function') {
            await chatMirror.ensure({ refresh: true })
            after = readSnapshot(scope)
          }
          setSnapshot(after)
          if (!narrationConfirmed(after, chatMirror, ops)) {
            setStatus({ kind: 'error', message: 'narrationUnconfirmed' })
            return
          }
          const remaining = resetKeys ? draftAfterReset(edits, before, after, resetKeys) : null
          setEdits(remaining)
          setStatus({ kind: remaining ? 'reset' : 'saved', confirmed: after })
        } catch {
          setStatus({ kind: 'error', message: 'narrationUnconfirmed' })
        } finally {
          narrationSaving.current = false
        }
      }

      const save = () => commitNarration(draftOps(edits))
      const discard = () => {
        if (narrationSaving.current) return
        setEdits(null)
        setStatus(null)
      }

      const applyReset = keys => {
        const supported = keys.filter(key => offered(snapshot, key))
        return commitNarration(supported.map(key => ({ op: 'unset', path: [key] })), supported)
      }
      const resetField = (key) => applyReset([key])
      const resetAll = () => applyReset([...EDITABLE])
      const resetTab = async (tabId) => {
        if (tabId === 'display') {
          if (chatDisabled) return
          return commitChat(displayOps(chatSnapshot.fields), 'visibilityReset')
        }
        const keys = TAB_FIELDS[tabId]
        if (keys !== undefined) await applyReset(keys)
      }
      const pageReset = (tabId) =>
        react.createElement(
          'div',
          { style: S.footer },
          react.createElement(
            'button',
            {
              type: 'button',
              style: S.button,
              disabled: tabId === 'display' ? chatDisabled : disabled || conflict,
              onClick: () => resetTab(tabId),
            },
            t(tabId === 'display' ? 'resetDisplay' : 'resetPage'),
          ),
        )
      const resetFor = (key, inactive = false) => resetButton(t, key, resetField, disabled || conflict || inactive)

      // The page is grouped into scannable blocks. `maxSentences` 0 means
      // "follow the detail preset", so its hint shows the budget that preset
      // allows right now (the host applies the same rule).
      const styleBudget = STYLE_BUDGET[draft.style] ?? STYLE_BUDGET.standard
      const maxSentencesHint =
        draft.maxSentences === 0
          ? t('maxSentencesFollow').replace('{count}', String(styleBudget))
          : t('maxSentencesHint')

      const progressInactive = !draft.enabled || !draft.liveProgress
      const missingProgress = missingProgressOption(snapshot, chatMirror)
      const basicElements = [
        toggleRow(t, draft, setField, 'enabled', t('enabled'), t('enabledHint'), disabled, resetFor('enabled')),
        offered(snapshot, 'liveProgress') &&
          toggleRow(t, draft, setField, 'liveProgress', t('liveProgress'), t(draft.enabled ? 'liveProgressHint' : 'progressDisabled'),
            disabled || !draft.enabled, resetFor('liveProgress', !draft.enabled)),
        offered(snapshot, 'longWaitProgress') &&
          toggleRow(t, draft, setField, 'longWaitProgress', t('longWaitProgress'),
            t(!draft.enabled ? 'progressDisabled' : !draft.liveProgress ? 'needsProgress' : 'longWaitProgressHint'),
            disabled || progressInactive, resetFor('longWaitProgress', progressInactive)),
        missingProgress && react.createElement('div', { key: 'progress-availability', style: S.row },
          react.createElement('div', { style: S.displayNote },
            t(missingProgress), ' ', t(dirty ? 'progressReviewDraft' : 'progressReload'))),
        selectRow(
          t,
          draft,
          setField,
          'style',
          t('style'),
          t('styleHint'),
          disabled,
          [
            ['concise', t('styleConcise')],
            ['standard', t('styleStandard')],
            ['verbose', t('styleVerbose')],
          ],
          resetFor('style'),
        ),
        selectRow(
          t,
          draft,
          setField,
          'contract',
          t('contract'),
          t('contractHint'),
          disabled,
          [
            ['full', t('contractFull')],
            ['compact', t('contractCompact')],
          ],
          resetFor('contract'),
        ),
        numberRow(
          t,
          draft,
          setField,
          'maxSentences',
          t('maxSentences'),
          maxSentencesHint,
          disabled,
          0,
          10,
          resetFor('maxSentences'),
        ),
        numberRow(
          t,
          draft,
          setField,
          'minToolCalls',
          t('minToolCalls'),
          t('minToolCallsHint'),
          disabled,
          0,
          10,
          resetFor('minToolCalls'),
        ),
        selectRow(
          t,
          { language: languageChoice(draft.language) },
          setField,
          'language',
          t('language'),
          t('languageHint'),
          disabled,
          [
            ['auto', t('languageAuto')],
            ['zh', t('languageZh')],
            ['en', t('languageEn')],
          ],
          resetFor('language'),
        ),
      ]

      const policy = resolveLocal(draft)
      const canEscalate = policy.enabled && policy.reminder
      const previewOn = canEscalate && policy.enforce
      const fixedPrompts = react.createElement(
        'div', { key: 'fixed', style: S.row },
        react.createElement('div', { style: S.rowText },
          react.createElement('div', { style: S.label }, t('fixedTitle')),
          react.createElement('div', { style: S.hint }, t('fixedHint')),
        ),
        react.createElement('div', { style: { ...S.control, flexWrap: 'wrap' }, role: 'group', 'aria-label': t('fixedTitle') },
          ...FIXED_PROMPTS.map(({ language, label }) => {
            const selected = policy.language === language && !policy.enforce
            const blocked = disabled || conflict || selected
            return react.createElement('button', {
              key: language, type: 'button', disabled: blocked, 'aria-pressed': selected,
              style: selected ? S.tabActive : blocked ? S.buttonDisabled : S.button,
              onClick: () => {
                if (blocked || narrationSaving.current) return
                setStatus(null)
                setEdits(previous => fixedPromptDraft(previous, snapshot, language))
              },
            }, t(label))
          }),
        ),
      )
      const promptElements = [
        toggleRow(
          t,
          draft,
          setField,
          'announcePlan',
          t('announcePlan'),
          t('announcePlanHint'),
          disabled,
          resetFor('announcePlan'),
        ),
        toggleRow(t, draft, setField, 'reminder', t('reminder'), t('reminderHint'), disabled, resetFor('reminder')),
        selectRow(
          t,
          draft,
          setField,
          'subagents',
          t('subagents'),
          t('subagentsHint'),
          disabled,
          [
            ['inherit', t('subagentInherit')],
            ['skip', t('subagentSkip')],
          ],
          resetFor('subagents'),
        ),
        toggleRow(t, draft, setField, 'enforce', t('enforce'), t(canEscalate ? 'enforceHint' : 'needsReminder'),
          disabled || !canEscalate, resetFor('enforce', !canEscalate)),
        numberRow(
          t,
          draft,
          setField,
          'escalateAfter',
          t('escalateAfter'),
          t(!canEscalate ? 'needsReminder' : !previewOn ? 'needsEnforcement' : 'escalateAfterHint'),
          disabled || !previewOn,
          1,
          5,
          resetFor('escalateAfter', !previewOn),
        ),
      ]

      const advancedElements = [
        toggleRow(
          t,
          draft,
          setField,
          'reportBlockers',
          t('reportBlockers'),
          t('reportBlockersHint'),
          disabled,
          resetFor('reportBlockers'),
        ),
        toggleRow(
          t,
          draft,
          setField,
          'ackSteering',
          t('ackSteering'),
          t('ackSteeringHint'),
          disabled,
          resetFor('ackSteering'),
        ),
        toggleRow(t, draft, setField, 'debug', t('debug'), t('debugHint'), disabled, resetFor('debug')),
      ]

      /** Render one titled block of rows. */
      const block = (key, title, children) =>
        react.createElement(
          'div',
          { key, style: S.section },
          react.createElement('div', { style: S.sectionHead }, react.createElement('div', { style: S.sectionTitle }, title)),
          ...children,
        )

      const preview = previewFor(draft, { silentSteps })
      const firstReminder = Math.max(policy.escalateAfter, policy.announcePlan ? 1 : policy.minToolCalls + 1)
      const level = previewLevel(policy, { silentSteps })
      const previewState = !policy.enabled ? 'previewOff'
        : !policy.reminder ? 'previewNoReminder'
        : !policy.enforce ? 'previewStatic'
        : level === 2 ? 'previewFollow' : level === 1 ? 'previewActive' : 'previewIdle'
      const previewMeta = t('previewMeta')
        .replace('{chars}', String(preview.chars + preview.reminderChars))
        .replace('{tokens}', String(preview.approxTokens))
      const previewBlock = react.createElement(
        'div',
        { key: 'preview', style: S.section },
        react.createElement(
          'div',
          { style: S.sectionHead },
          react.createElement('div', { style: S.sectionTitle }, t('previewTitle')),
          react.createElement('div', { style: S.hint }, previewMeta),
        ),
        numberRow(t, { silentSteps }, (_, value) => setSilentSteps(value ?? 0), 'silentSteps',
          t('previewSteps'), previewOn ? t('previewThreshold').replace('{limit}', String(policy.minToolCalls))
            .replace('{count}', String(firstReminder)).replace('{follow}', String(firstReminder + FOLLOW_UP_GAP)) : '',
          snapshot.status !== 'ready' || !previewOn, 0, 11 + FOLLOW_UP_GAP),
        react.createElement('div', { role: 'status', style: S.note }, t(previewState)),
        react.createElement(
          'pre',
          { style: S.preview },
          [preview.text, preview.reminder].filter((part) => part !== '').join('\n\n'),
        ),
        policy.enabled && policy.language === 'auto' && react.createElement('div', { style: S.note }, t('previewAuto')),
        policy.enabled && react.createElement('div', { style: S.note }, t('previewNote')),
      )

      const visibility = react.createElement(
        'div',
        { key: 'visibility', style: S.section },
        react.createElement(
          'div',
          { style: S.sectionHead },
          react.createElement('div', { style: S.sectionTitle }, t('sectionDisplay')),
          react.createElement('div', { style: S.displayNote }, t('visibilityDescription')),
        ),
        chatSnapshot.status === 'unverified'
          ? react.createElement('div', { style: S.displayNote, role: 'status' }, t('visibilityUnverified'))
          : formNotice(chatSnapshot, 'visibilityUnavailable'),
        currentChat && react.createElement('div', { style: S.displayNote }, currentChat),
        supportsReplies && chatValue.foldedReplies === 'final' && chatValue.collapseTiming === 'completion' &&
          ['compact', 'standard', 'detailed'].includes(chatValue.transcriptView) &&
          react.createElement('div', { style: S.displayNote }, t('visibilityFolded')),
        chatSnapshot.fields === STEP_FIELDS && react.createElement('div', { style: S.displayNote }, t('visibilityStepsOnly')),
        react.createElement(
          'div',
          { style: S.footer },
          react.createElement('button', {
            type: 'button', style: chatDisabled ? S.buttonDisabled : S.buttonPrimary,
            disabled: chatDisabled, onClick: () => applyDisplayPreset(COLLAPSE),
          }, t('presetCollapse')),
          react.createElement('button', {
            type: 'button', style: chatDisabled ? S.buttonDisabled : S.button,
            disabled: chatDisabled, onClick: () => applyDisplayPreset(EXPAND),
          }, t('presetExpand')),
          react.createElement('span', {
            style: chatSaved ? S.status : S.displayNote,
            role: 'status', 'aria-atomic': true,
          }, chatStatus?.kind === 'saving' ? t('saving')
            : chatSaved ? t(chatStatus.success) : ''),
          chatStatus?.kind === 'error'
            ? react.createElement('span', { style: S.error, role: 'alert' }, t(chatStatus.message))
            : null,
        ),
        supportsReplies && react.createElement('div', { style: S.displayNote }, t('presetCollapseHint')),
        supportsReplies && react.createElement('div', { style: S.displayNote }, t('presetExpandHint')),
        selectRow(t, chatValue, setVisibility, 'transcriptView', t('transcriptView'), null, chatDisabled, [
          ['compact', t('viewCompact')],
          ['standard', t('viewStandard')],
          ['detailed', t('viewDetailed')],
          ['verbose', t('viewVerbose')],
        ]),
        selectRow(t, chatValue, setVisibility, 'collapseTiming', t('collapseTiming'), null, chatDisabled, [
          ['completion', t('collapseCompletion')],
          ['next-input', t('collapseNextInput')],
        ]),
        supportsReplies && selectRow(t, chatValue, setVisibility, 'foldedReplies', t('foldedReplies'), null, chatDisabled, [
          ['all', t('repliesAll')],
          ['final', t('repliesFinal')],
        ]),
        react.createElement('div', { style: S.displayNote }, t('visibilityNote')),
      )

      const foldState = foldStatus?.state
      const foldStateText =
        foldStatus?.stale === true
          ? t('interjectionStale')
          : foldState === 'patched'
          ? t('interjectionPatched')
          : foldState === 'original'
            ? t('interjectionOriginal')
            : foldState === 'mixed'
              ? t('interjectionMixed')
              : foldState === 'missing'
                ? t('interjectionMissing')
                : foldState === 'unknown'
                  ? t('interjectionUnknown')
                  : '—'
      const canChange = action => !disabled && foldAllowed(foldStatus, action)
      const runFoldPatch = action => {
        if (canChange(action) && canWrite(readSnapshot(scope))) return foldControl.change(action)
      }
      const foldMessage = { loading: 'interjectionLoading', saving: 'interjectionSaving',
        unavailable: 'interjectionUnavailable', unconfirmed: 'interjectionUnconfirmed' }[foldNotice.kind]
      const blocked = (foldState === 'original' || foldState === 'patched') &&
        !foldAllowed(foldStatus, 'apply') && !foldAllowed(foldStatus, 'revert')
      const interjection = react.createElement(
        'div',
        { key: 'interjection', style: S.section },
        react.createElement(
          'div',
          { style: S.sectionHead },
          react.createElement('div', { style: S.sectionTitle }, t('sectionInterjection')),
          react.createElement('div', { style: S.hint }, t('interjectionDescription')),
        ),
        react.createElement('div', { style: S.note }, t('interjectionExample')),
        react.createElement('div', { style: S.note }, t('interjectionEffect')),
        react.createElement(
          'div',
          { style: S.note, role: 'status' },
          foldMessage ? t(foldMessage) : t('interjectionStatus').replace('{state}', foldStateText),
        ),
        blocked ? react.createElement('div', { style: S.note }, t('interjectionBlocked')) : null,
        foldNotice?.kind === 'saved' ? react.createElement('div', { style: S.status }, t('interjectionSaved')) : null,
        foldNotice?.kind === 'reverted'
          ? react.createElement('div', { style: S.status }, t('interjectionReverted'))
          : null,
        foldNotice?.kind === 'error'
          ? react.createElement('div', { style: S.error, role: 'alert' }, `${t('interjectionFailed')}\n${foldNotice.message ?? ''}`)
          : null,
        react.createElement(
          'div',
          { style: S.footer },
          react.createElement(
            'button',
            {
              type: 'button',
              style: S.button,
              disabled: !canChange('apply'),
              onClick: () => runFoldPatch('apply'),
            },
            t('interjectionEnable'),
          ),
          react.createElement(
            'button',
            {
              type: 'button',
              style: S.button,
              disabled: !canChange('revert'),
              onClick: () => runFoldPatch('revert'),
            },
            t('interjectionDisable'),
          ),
          ['error', 'unavailable', 'unconfirmed'].includes(foldNotice.kind)
            ? react.createElement('button', { type: 'button', style: S.button, onClick: foldControl.refresh }, t('interjectionRetry'))
            : null,
        ),
        react.createElement('div', { style: S.note }, t('interjectionNote')),
      )

      const currentNotice = status?.confirmed && status.confirmed.revision === snapshot.revision &&
        narrationInSync(snapshot, chatMirror) && EDITABLE.every(key => sameSetting(status.confirmed, snapshot, key))
      const footer = react.createElement(
        'div',
        { style: S.footer },
        react.createElement(
          'button',
          {
            type: 'button',
            style: dirty && !disabled && !conflict ? S.buttonPrimary : S.buttonDisabled,
            disabled: !dirty || disabled || conflict,
            onClick: save,
          },
          status?.kind === 'saving' ? t('saving') : t('save'),
        ),
        react.createElement(
          'button',
          { type: 'button', style: S.button, disabled: !dirty || status?.kind === 'saving', onClick: discard },
          t('discard'),
        ),
        currentNotice && status.kind === 'saved' ? react.createElement('span', { role: 'status', style: S.status }, t('saved')) : null,
        currentNotice && status.kind === 'reset' ? react.createElement('span', { role: 'status', style: S.note }, t('resetDone')) : null,
        status?.kind === 'error'
          ? react.createElement('span', { style: S.error, role: 'alert' }, t(status.message))
          : null,
      )

      // Horizontal tabs keep the page short. Every panel stays mounted (only
      // the inactive ones are display:none) so the preview and the fold status
      // keep updating while another tab is open.
      const intro = (key) => react.createElement('div', { style: S.intro }, t(key))
      const tabs = [
        { id: 'basic', label: t('tabBasic'), content: [intro('introBasic'), ...basicElements, pageReset('basic')] },
        { id: 'prompt', label: t('tabPrompt'), content: [intro('introPrompt'), ...promptElements, fixedPrompts, previewBlock, pageReset('prompt')] },
        { id: 'display', label: t('tabDisplay'), content: [intro('introDisplay'), visibility, pageReset('display')] },
        { id: 'interjection', label: t('tabInterjection'), content: [intro('introInterjection'), interjection] },
        { id: 'advanced', label: t('tabAdvanced'), content: [intro('introAdvanced'), ...advancedElements, pageReset('advanced')] },
      ]

      // An edit can start or finish while the result is visible. Choose the
      // next step from the current draft, not the state when checking began.
      const versionAction = {
        versionMismatch: 'versionRefresh', versionFilesNewer: 'versionRestart', versionFilesDiffer: 'versionReviewSource',
      }[updateState.kind]
      const updateText = updateState.kind === 'idle' ? ''
        : updateState.kind === 'checking' ? t('versionChecking')
        : updateState.kind === 'failed' ? t('versionFailed')
        : t(updateState.kind).replace('{version}', updateState.version ?? '').replace('{fileVersion}', updateState.fileVersion ?? '')
          + (versionAction ? ` ${t(dirty ? 'progressReviewDraft' : versionAction)}` : '')
      const versionBlock = react.createElement(
        'div',
        { key: 'version', style: S.versionBox },
        react.createElement(
          'div',
          { style: S.versionText },
          t('versionCurrent').replace('{version}', PLUGIN_VERSION),
        ),
        react.createElement(
          'button',
          {
            type: 'button',
            style: updateState.kind === 'checking' ? S.buttonDisabled : S.button,
            disabled: updateState.kind === 'checking',
            onClick: versionCheck.run,
          },
          t('versionCheck'),
        ),
        react.createElement('div', { style: S.versionFeedback },
          react.createElement('div', { role: 'status', 'aria-atomic': true }, updateText),
          react.createElement('div', { style: S.versionHint }, t('versionHint')),
        ),
      )

      return react.createElement(
        'div',
        { style: surface === 'panel' ? S.panelRoot : S.root },
        formNotice(snapshot, 'unavailable'),
        conflict && canWrite(snapshot) ? react.createElement('div', { role: 'alert', style: S.error },
          `${t('changedElsewhere')} ${Object.keys(edits.fields).map(key => t(key)).join(', ')} `,
          react.createElement('button', { type: 'button', style: S.button, onClick: () => {
            setEdits(reconcileDraft(edits, snapshot, unsupported))
            setStatus(null)
          } }, t(unsupported.length ? 'keepSupportedEdits' : 'keepEdits')),
        ) : null,
        react.createElement(
          'div',
          { style: S.header },
          react.createElement('div', { style: S.brandMark }, '✎'),
          react.createElement(
            'div',
            { style: S.headerText },
            react.createElement('div', { style: S.headerTitle }, t('title')),
            react.createElement('div', { style: S.headerSub }, t('headerSub')),
          ),
          react.createElement(
            'button',
            {
              type: 'button',
              style: S.button,
              disabled: disabled || conflict,
              onClick: resetAll,
            },
            t('resetAll'),
          ),
        ),
        react.createElement(
          'div',
          { style: S.tabTrack },
          ...tabs.map((tab) =>
            react.createElement(
              'button',
              {
                key: `tab-${tab.id}`,
                type: 'button',
                'aria-pressed': activeTab === tab.id,
                style: activeTab === tab.id ? S.tabActive : S.tab,
                onClick: () => setActiveTab(tab.id),
              },
              tab.label,
            ),
          ),
        ),
        ...tabs.map((tab) =>
          react.createElement(
            'div',
            { key: `panel-${tab.id}`, style: activeTab === tab.id ? S.card : { display: 'none' } },
            ...tab.content,
          ),
        ),
        activeTab === 'display' && dirty && react.createElement('div', { style: S.displayNote }, t('narrationDraft')),
        (activeTab !== 'display' || dirty) && footer,
        versionBlock,
        activeTab !== 'display' && react.createElement('div', { style: S.note }, t('note')),
      )
    }

    /** Required services (cordis fiber inject). */
    const inject = ['slots', 'locale', 'configForms']

    /**
     * Mount the row configuration page while the Host serves this namespace.
     * @param ctx - the browser plugin context.
     */
    function apply(ctx) {
      const t = ctx.locale.bind(LOCALE_NS)
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'interim-narration: dictionaries')

      const scope = ctx.configForms.get(SETTINGS_NS)
      // Standalone dock, not a chat message. Session data comes exclusively
      // from DSH's scoped projections; never poll the DOM or replay a log.
      const progressScope = {
        subscribe: fn => scope.subscribe(fn), getSnapshot: () => scope.getSnapshot(),
        // A localhost browser may be using a tunnel to a different machine.
        clocks: progressClocks('dshDesktop' in globalThis && ctx.get?.('connection')?.isLoopback === true),
      }
      ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () =>
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'interim-narration-progress', order: 15,
          label: () => t('progressTitle'), locale: LOCALE_NS,
        }, props => {
          const { session, sessionId, useProjection, useChat, useMobile } = props
          if (!session?.running || !sessionId || session.sessionId !== sessionId ||
              typeof useProjection !== 'function' || typeof useChat !== 'function' ||
              typeof react.useSyncExternalStore !== 'function' || typeof scope.subscribe !== 'function') return null
          return react.createElement(ProgressDock, { key: sessionId, session, useProjection, useChat,
            useMobile: typeof useMobile === 'function' ? useMobile : () => false, scope: progressScope, t })
        }))), 'interim-narration: silent tool progress')
      // The Chat namespace is served by the ui-chat host package. It is read
      // guarded: on a deployment without the chat surface the display block
      // simply renders as unavailable.
      let chatScope = null, chatMirror = null
      try {
        chatScope = ctx.configForms.get(CHAT_SETTINGS_NS)
        chatMirror = ctx.configForms.describe?.()
      } catch {
        chatScope = null
      }

      ctx.effect(
        () =>
          ctx.configForms.whileServed([SETTINGS_NS], () =>
            ctx.slots.inject('plugins.row.config', () =>
              ctx.slots.register(
                {
                  name: 'plugins.row.config',
                  key: ROW_KEY,
                  order: 40,
                  label: () => t('title'),
                  locale: LOCALE_NS,
                },
                (props) =>
                  props && props.view === 'summary'
                    ? react.createElement(summaryLine, { ...props, t })
                    : react.createElement(NarrationSettingsPage, { ...props, t, scope, chatScope, chatMirror }),
              ),
            ),
          ),
        'interim-narration: row config page',
      )

      // Also expose the same page as a top-level Settings section, so the whole
      // configuration lives under 设置 → 过程叙述 next to the host's own pages.
      // The Plugins page keeps its 配置 button as a shortcut.
      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'interim-narration',
                order: 22,
                label: () => t('title'),
                locale: LOCALE_NS,
              },
              (props) => react.createElement(NarrationSettingsPage, { ...props, t, scope, chatScope, chatMirror }),
            ),
          ),
        'interim-narration: settings section',
      )

      // Optional sidebar entry: the Host selects the "main" panel keyed by the
      // same id when the row is clicked. Guarded by slots.inject so a Host
      // without a sidebar simply keeps the Settings section.
      ctx.effect(
        () =>
          ctx.slots.inject('main', () =>
            ctx.slots.register(
              { name: 'main', key: PANEL_ID, locale: LOCALE_NS, inject: () => ({ t }) },
              (props) =>
                react.createElement(NarrationSettingsPage, { ...props, t, scope, chatScope, chatMirror, surface: 'panel' }),
            ),
          ),
        'interim-narration: sidebar panel',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 60,
                label: () => t('navLabel'),
                locale: LOCALE_NS,
              },
              (owner = {}) => react.createElement(SidebarIcon, { size: owner.size ?? 16 }),
            ),
          ),
        'interim-narration: sidebar entry',
      )

      // Optional `/narration` composer command (newer hosts only). `ctx.inject`
      // is the dependency form: on a host without the `commandUi` service the
      // callback never runs, so older deployments keep working unchanged.
      ctx.inject(['commandUi'], (commandCtx) => {
        const command = commandCtx.get('commandUi')
        if (!command || typeof command.register !== 'function') return
        commandCtx.effect(
          () =>
            command.register({
              name: COMMAND_NAME,
              label: () => t('commandLabel'),
              description: () => t('commandDescription'),
              available: () => true,
              ui: {
                kind: 'popupSelect',
                searchLabels: () => ({
                  placeholder: t('commandSearchPlaceholder'),
                  empty: t('commandSearchEmpty'),
                  noResults: t('commandSearchEmpty'),
                }),
                options: async () => commandOptions(t, scope, chatScope, chatMirror),
                onSelect: async (option) => commandSelect(option, scope, chatScope, chatMirror, t),
              },
            }),
          'interim-narration: /narration',
        )
      })
    }

    exports.inject = inject
    exports.apply = apply
    // Test hook: the prompt preview must match the host's builders exactly.
    exports.__preview = previewFor
    exports.__progress = { key: PROGRESS_KEY, progressVisible, progressLabels, hasLiveReply }
    exports.__version = PLUGIN_VERSION
    exports.__versionInfo = versionInfo
    exports.__createVersionCheck = createVersionCheck
    exports.__fold = { createFoldControl, foldAllowed }
    // Test hook: same function the page component uses, so the test cannot
    // pass against a copy that drifted from the real control.
    exports.__boundedNumber = parseBoundedNumber
    exports.__draft = { editDraft, reconcileDraft, draftOps }
    return module.exports
  },
})
