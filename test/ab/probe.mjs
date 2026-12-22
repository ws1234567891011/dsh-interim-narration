// Loaded in a clean headless profile only. A single synthetic lookup tool
// makes task length comparable without giving the model access to files.
import { writeFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { observeRun } from './metrics.mjs'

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
export function apply(ctx) {
  const observer = observeRun()
  ctx.tools.register(defineTool({
    name: 'lookup_record',
    description: '按编号查一条虚构的业务记录。关联记录必须用返回的编号另查。',
    parameters: { id: { type: 'string', required: true, description: '记录编号' } },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
    async execute({ id }) { return records.get(id.trim().toUpperCase()) ?? '未找到该编号。' },
  }))
  ctx.on('session/event', (_, event) => {
    if (event.type === 'assistant/message' && !event.data.interrupted) observer.commit(event.data.message.content)
    if (event.type === 'turn/end') writeFileSync('counts.json', JSON.stringify(observer.snapshot()))
  })
}
