// Loaded in a clean headless profile only. A single synthetic lookup tool
// makes task length comparable without giving the model access to files.
import { writeFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { SECTION_NAME, REMINDER_SECTION_NAME, buildPreview, resolveConfig } from 'dsh-interim-narration'
import { observeTrial } from './admission.mjs'
import { deliveryCounts, observeRun } from './metrics.mjs'
import { observeStreams } from './stream-probe.mjs'

const records = new Map([
  ['Q7', '交付地点：榆林仓。'],
  ['A1', '应付 730 元。对应的付款记录编号为 P4。'],
  ['P4', '实付 700 元。差额说明在 M3。'],
  ['M3', '另有补付款，凭证 B8。'],
  ['B8', '补付款已到账 20 元，无其他款项。'],
  ['R2', '旧库存数据已作废，不能据此出货。有效批次为 C6。'],
  ['C6', '到货 46 箱；质检记录为 T9。'],
  ['T9', '其中 7 箱破损不可发货，其余合格。'],
])

export const name = 'narration-eval-probe'
export const inject = ['tools']
export function apply(ctx, { arm }) {
  if (!['off', 'full', 'compact'].includes(arm)) throw new Error('Unknown benchmark arm')
  const config = resolveConfig({ enabled: arm !== 'off', language: 'zh', contract: arm === 'compact' ? 'compact' : 'full' })
  ctx.tools.register(defineTool({
    name: 'lookup_record',
    description: '按编号查一条虚构的业务记录。关联记录必须用返回的编号另查。',
    parameters: { id: { type: 'string', required: true, description: '记录编号' } },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
    async execute({ id }) { return records.get(id.trim().toUpperCase()) ?? '未找到该编号。' },
  }))
  // Six-step trials cannot reach the optional third reminder (batch 8+).
  const traces = []
  const settled = observeStreams(ctx, marker => traces.push(marker))
  observeTrial(ctx, {
    isLoopRequest: isAgentLoopRequest,
    observer: observeRun(),
    expected: {
      main: SECTION_NAME, tail: REMINDER_SECTION_NAME,
      contract: buildPreview(config).text.trim(),
      reminders: [0, 1, 4].map(silentSteps => buildPreview(config, { silentSteps }).reminder.trim()),
    },
    finish(counts, key) {
      const delivery = settled() && deliveryCounts(traces, counts)
      writeFileSync('counts.json', JSON.stringify({ counts: delivery ? { ...counts, ...delivery } : null, key }))
    },
  })
}
