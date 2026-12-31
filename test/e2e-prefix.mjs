// Measure where DSH serializes a changed reminder, not provider cache hits.
// Replay silence with and without a recovery. No model credentials,
// external endpoints, request logs or persistent DSH profiles are involved.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCli, installStreamProbe, isolatedEnv, removeDir, runCli } from './e2e-cli.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
// Exercise both Responses forms without adding another model request.
const unphasedStep = 9
const opening = '先查代理列表，再比对两次返回的数量。'
const scenarios = [
  // Both paths open once, then call silently. The third request already has
  // the look-ahead rule but no escalation, whether it answers or calls again.
  { name: 'finish-at-limit', batches: 2, notes: new Map([[1, opening]]), changes: [] },
  { name: 'cross-limit', batches: 3, notes: new Map([[1, opening],
    [3, '前两次的数量相同，接下来核对代理状态。']]), changes: [] },
  // Both long sequences run past batch 8. Elapsed batches alone must not rearm.
  { name: 'silent', batches: 13, notes: new Map(), changes: [1, 4] },
  {
    name: 'rearm', batches: 13, changes: [1, 4, 8],
    notes: new Map([
      [5, '前四批都已返回代理列表，接下来核对各批的代理数量。'],
      [6, '**One moment**, please.'],
      [7, '我正在\n处理。'], // Soft wraps must not interrupt the three silent batches.
      [8, '我还在处理中，请您稍候。'],
      [unphasedStep, '已核对八批代理数量，接下来检查最后五批的状态。'], // No fourth update after another recovery.
    ]),
  },
]
const markers = ['最近一轮出现过', '进度检查：', '进展接续：']
const updatePattern = new RegExp(markers.join('|'), 'gu')
const reminderTitle = '## 过程叙述提醒'
const answer = 'PREFIX-OK'
const tool = 'list_agents'
const callId = step => `call_prefix_${step}`
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Messages moves its ephemeral cache breakpoint when appending a new turn
// fragment. The *only* allowed difference is removal of that marker from
// the old tail's last content block. Keep every other byte under comparison,
// including any cache_control keys nested in tool data.
function tailWithoutBreakpoint(message) {
  const content = message?.content
  const last = Array.isArray(content) && content.at(-1)
  if (last?.cache_control?.type !== 'ephemeral') return undefined
  const { cache_control, ...block } = last
  return digest({ ...message, content: [...content.slice(0, -1), block] })
}

// Capture order, not just the presence of a note before a *result*. Responses
// and Messages preserve item order. Completions replays content and calls as
// sibling fields; stream-probe independently checks the actual order there.
function assistantMarkers(m, api, step, note, expectedPhase = 'commentary') {
  const markers = []
  function prose(value) {
    if (typeof value === 'string' && value.trim()) markers.push(value === note ? `note:${step}` : 'unexpected text')
  }
  function call(id) { markers.push(id === callId(step) ? `call:${step}` : 'unexpected call') }
  if (api === 'openai-responses' && m.type === 'function_call') call(m.call_id)
  if (m.role !== 'assistant') return markers
  if (api === 'openai-responses') {
    if (m.type === 'message' && (m.phase ?? null) === expectedPhase) {
      for (const part of m.content) if (part.type === 'output_text') prose(part.text)
    }
  } else {
    if (typeof m.content === 'string') prose(m.content)
    else for (const part of m.content ?? []) {
      if (part.type === 'text') prose(part.text)
      if (part.type === 'tool_use') call(part.id)
    }
    for (const item of m.tool_calls ?? []) call(item.id)
  }
  return markers
}

// Swapping a call and its note used to pass because both preceded the result.
{
  const note = 'Public progress.'
  const message = { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: note }] }
  const call = { type: 'function_call', call_id: callId(1) }
  const trace = items => items.flatMap(item => assistantMarkers(item, 'openai-responses', 1, note))
  assert.deepEqual(trace([message, call]), ['note:1', 'call:1'])
  assert.deepEqual(trace([call, message]), ['call:1', 'note:1'])
  assert.deepEqual(trace([{ ...message, phase: 'final_answer' }, call]), ['call:1'])
  const unphased = { ...message, phase: undefined }
  assert.deepEqual(trace([unphased, call]), ['call:1'])
  assert.deepEqual(assistantMarkers(unphased, 'openai-responses', 1, note, null), ['note:1'])
  assert.deepEqual(trace([{ type: 'reasoning', get content() { throw new Error('not public') } }, call]), ['call:1'])
  const reversed = { role: 'assistant', content: [{ type: 'tool_use', id: callId(1) }, { type: 'text', text: note }] }
  assert.deepEqual(assistantMarkers(reversed, 'anthropic-messages', 1, note), ['call:1', 'note:1'])
}

// Only retain digests, counts and positions from the mock boundary. The title
// generator can see the task but must never advance the scripted tool sequence.
function inspectRequest(body, api, task, notes) {
  const responses = api === 'openai-responses'
  const messagesApi = api === 'anthropic-messages'
  const messages = responses ? body.input : body.messages
  if (!Array.isArray(messages) || !body.tools?.some(t => (responses || messagesApi ? t.name : t.function?.name) === tool)) return null
  // Only text blocks carry instructions or visible notes. In particular,
  // never count text nested in a Messages tool_result or a tool's arguments.
  const text = m => typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content : [])
    .filter(part => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
    .map(part => part.text).join('\n')
  const initial = messagesApi ? text({ content: body.system }) : body.instructions ?? ''
  const user = messages.findIndex(m => m.role === 'user' && text(m).includes(task))
  if (user < 0) return null
  const header = [initial, ...messages.slice(0, user).filter(m =>
    m.role === 'system' || m.role === 'developer').map(text)].join('\n')
  const updates = []
  let reminders = 0
  // Count occurrences, not just messages: two copies can be in the same
  // reminder, or one can escape the reminder's heading entirely.
  function inspectInstruction(value, position, role) {
    reminders += value.split(reminderTitle).length - 1
    for (const match of value.matchAll(updatePattern)) {
      updates.push({ position, role, level: markers.indexOf(match[0]) + 1,
        titled: value.lastIndexOf(reminderTitle, match.index) >= 0 })
    }
  }
  inspectInstruction(initial, -1, 'system')
  const returned = []
  const delivered = []
  for (const [i, m] of messages.entries()) {
    const instruction = m.role === 'system' || m.role === 'developer' ||
      (m.role === 'user' && text(m).includes('<system-reminder>'))
    if (instruction) inspectInstruction(text(m), i, m.role)
    const step = returned.length + 1
    delivered.push(...assistantMarkers(m, api, step, notes.get(step), step === unphasedStep ? null : 'commentary'))
    if (messagesApi && m.role === 'user' && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'tool_result' && part.tool_use_id?.startsWith('call_prefix_')) returned.push(part.tool_use_id)
      }
    }
    if (responses ? m.type === 'function_call_output' : m.role === 'tool') {
      const id = responses ? m.call_id : m.tool_call_id
      if (id?.startsWith('call_prefix_')) returned.push(id)
    }
  }
  return {
    updates, reminders, returned, delivered, parts: messages.map(digest),
    unmarkedTail: messagesApi ? tailWithoutBreakpoint(messages.at(-1)) : undefined,
    mockModel: body.model === 'mock-model',
    prefix: digest([body.instructions, body.system, body.tools]),
    sections: header.includes('## 过程叙述（') && header.includes(reminderTitle),
    publicFirst: header.includes('同一次回复') && header.includes('再调用工具'),
    lookAhead: header.split('算上下一批，本轮累计超过 2 次工具调用时').length - 1,
  }
}

function completionsStream(res, step, invoke, content) {
  const base = { id: `chatcmpl-${step}`, object: 'chat.completion.chunk', model: 'mock-model', created: 1 }
  const send = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ ...base,
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`)
  const tool_calls = [{ index: 0, type: 'function', id: callId(step), function: { name: tool, arguments: '{}' } }]
  // Some gateways deliver the first public text and call in the same delta.
  if (invoke && content && step === 5) send({ role: 'assistant', content, tool_calls }, null)
  else {
    if (content) send({ role: 'assistant', content }, null)
    if (invoke) send(content ? { tool_calls } : { role: 'assistant', tool_calls }, null)
  }
  send({}, invoke ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
}

function responsesStream(res, step, invoke, content) {
  let seq = 0
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`)
  const response = { id: `resp_${step}`, object: 'response', model: 'mock-model', created_at: 1 }
  send('response.created', { response: { ...response, status: 'in_progress', output: [] } })
  const output = []
  // Public output_text can arrive without a phase. Preserve the explicit
  // commentary cases too: the adapter must not erase a supplied phase.
  const unphased = invoke && step === unphasedStep
  if (content) output.push({ type: 'message', id: `msg_${step}`, role: 'assistant',
    ...(unphased ? {} : { phase: invoke ? 'commentary' : 'final_answer' }), content: [] })
  if (invoke) output.push({ type: 'function_call', id: `fc_${step}`, call_id: callId(step), name: tool, arguments: '' })
  for (const [output_index, item] of output.entries()) {
    const where = { output_index, item_id: item.id }
    send('response.output_item.added', { output_index, item: { ...item, status: 'in_progress' } })
    if (item.type === 'function_call') {
      send('response.function_call_arguments.delta', { ...where, delta: '{}' })
      send('response.function_call_arguments.done', { ...where, arguments: '{}' })
      item.arguments = '{}'
    } else {
      const part = { type: 'output_text', text: '', annotations: [] }
      send('response.content_part.added', { ...where, content_index: 0, part })
      const deltas = unphased ? [content.slice(0, 3), content.slice(3)] : [content]
      for (const delta of deltas) send('response.output_text.delta', { ...where, content_index: 0, delta })
      send('response.output_text.done', { ...where, content_index: 0, text: content })
      part.text = content
      send('response.content_part.done', { ...where, content_index: 0, part })
      item.content.push(part)
    }
    item.status = 'completed'
    send('response.output_item.done', { output_index, item })
  }
  send('response.completed', { response: { ...response, status: 'completed', output } })
  res.end()
}

function messagesStream(res, step, invoke, content) {
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  send('message_start', { message: {
    id: `msg_${step}`, type: 'message', role: 'assistant', model: 'mock-model', content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
  } })
  let index = 0
  if (content) {
    send('content_block_start', { index, content_block: { type: 'text', text: '' } })
    send('content_block_delta', { index, delta: { type: 'text_delta', text: content } })
    send('content_block_stop', { index })
    index++
  }
  if (invoke) {
    send('content_block_start', { index, content_block: { type: 'tool_use', id: callId(step), name: tool, input: {} } })
    send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: '{}' } })
    send('content_block_stop', { index })
  }
  send('message_delta', { delta: { stop_reason: invoke ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
  send('message_stop', {})
  res.end()
}

const routes = [
  { api: 'openai-completions', endpoint: '/v1/chat/completions', stream: completionsStream },
  { api: 'openai-responses', endpoint: '/v1/responses', stream: responsesStream },
  { api: 'anthropic-messages', endpoint: '/v1/messages', stream: messagesStream, incremental: true },
]

async function run(cli, { api, endpoint, stream, incremental }, enforce, scenario) {
  const { name, batches, notes } = scenario
  // Only Messages opts in to native mid-conversation system updates. The
  // other fixtures must keep both original reminders, but never get a third.
  const changes = incremental ? scenario.changes : scenario.changes.slice(0, 2)
  const task = `Run separate read-only tool batches for the narration prefix check.`
  const facts = []
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url.split('?')[0] !== endpoint) {
      res.writeHead(404).end()
      return
    }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const entry = inspectRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')), api, task, notes)
      if (entry) facts.push(entry)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const invoke = entry !== null && facts.length <= batches
      stream(res, facts.length, invoke, invoke ? notes.get(facts.length) : answer)
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-narration-prefix-'))
  const profile = 'narration-prefix'
  const label = `${api} ${name} enforce=${enforce}`
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const init = await runCli(cli, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], { cwd: tmp })
    assert.equal(init.status, 0, `${label}: profile creation failed`)
    const profileDir = path.join(isolatedEnv(tmp).DSH_HOME, 'profiles', profile)
    const dest = path.join(profileDir, 'node_modules', 'dsh-interim-narration')
    const trace = path.join(tmp, 'stream.log')
    fs.cpSync(path.join(root, 'lib'), path.join(dest, 'lib'), { recursive: true })
    for (const file of ['package.json', 'cordis.patch.yml']) fs.copyFileSync(path.join(root, file), path.join(dest, file))
    const overlay = path.join(tmp, 'prefix.yml')
    const baseURL = `http://127.0.0.1:${server.address().port}${api === 'anthropic-messages' ? '' : '/v1'}`
    const mock = { api, apiKeyEnv: 'MOCK_API_KEY', baseURL, models: [{ id: 'mock-model' }] }
    if (incremental) mock.compat = { supportsMidConvoSystemMessages: true }
    fs.writeFileSync(overlay, JSON.stringify([
      { id: 'llm-pi-ai', config: { providers: { mock } } },
      { id: 'agent-default-model', config: { provider: 'mock', model: 'mock-model' } },
      { insert: [
        { id: 'dsh-interim-narration', name: 'dsh-interim-narration', config: { language: 'zh', enforce } },
        installStreamProbe(profileDir, trace),
      ] },
    ]))
    const result = await runCli(cli, ['--profile', profile, '--patch', overlay, task], { cwd: tmp, marker: answer })
    assert.equal(result.status, 0, `${label}: CLI failed after ${facts.length} main requests`)
    assert.ok(result.sawAnswer, `${label}: missing final answer`)
    assert.equal(facts.length, batches + 1, `${label}: expected one request per batch, then an answer`)
    const expectedTrace = Array.from({ length: batches }, (_, i) => notes.has(i + 1) ? 'TC/TC' : 'C/C')
    assert.deepEqual(fs.readFileSync(trace, 'utf8').trim().split('\n'), [...expectedTrace, 'T/T'],
      `${label}: live/committed text and call order`)
    for (const [index, current] of facts.entries()) {
      assert.ok(current.mockModel, `${label}: unexpected model at request ${index + 1}`)
      assert.ok(current.sections, `${label}: missing initial plugin sections`)
      assert.ok(current.publicFirst, `${label}: missing public-text-first instruction`)
      assert.equal(current.lookAhead, 2, `${label}: expected the next-batch rule in both initial sections`)
      assert.deepEqual(current.returned, Array.from({ length: index }, (_, i) => callId(i + 1)), `${label}: missing tool round trip`)
      const expectedOrder = current.returned.flatMap((_, i) => {
        const step = i + 1
        return notes.has(step) ? [`note:${step}`, `call:${step}`] : [`call:${step}`]
      })
      assert.deepEqual(current.delivered, expectedOrder, `${label}: wrong public text/call order at request ${index + 1}`)
      const previous = facts[index - 1]
      if (previous) {
        const last = previous.parts.length - 1
        const moved = previous.unmarkedTail !== undefined && previous.unmarkedTail === current.parts[last]
        const changed = previous.parts.findIndex((hash, i) => current.parts[i] !== hash && !(moved && i === last))
        console.log(`prefix: ${label} step=${index + 1} preserved=${changed < 0 ? previous.parts.length : changed}/${previous.parts.length} movedBreakpoint=${moved} updates=${current.updates.length}`)
        assert.ok(previous.prefix === current.prefix, `${label}: instructions or tool definitions changed`)
        assert.equal(changed, -1, `${label}: previously sent message changed`)
      }
      // Request index equals the number of completed tool batches.
      const expected = enforce ? changes.filter(step => step <= index).map((_, i) => i + 1) : []
      assert.deepEqual(current.updates.map(u => u.level), expected, `${label}: unexpected reminder at request ${index + 1}`)
      // A reset to the initial wording adds a section but no escalation marker.
      assert.equal(current.reminders, facts[0].reminders + expected.length, `${label}: unexpected reminder section at request ${index + 1}`)
      for (const update of current.updates) {
        assert.ok(update.titled, `${label}: extra line outside the reminder`)
        if (incremental) assert.equal(update.role, 'system', `${label}: expected a native system reminder`)
        const prior = facts[changes[update.level - 1] - 1]
        assert.ok(update.position >= prior.parts.length, `${label}: escalation rewrote the prefix`)
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
    removeDir(tmp)
  }
}

const cli = findCli()
if (!cli) {
  if (process.env.DSH_E2E_REQUIRED === '1') throw new Error('Required DSH launcher not found')
  console.log('e2e-prefix: SKIPPED - no DSH launcher found (set DSH_CLI to run)')
} else {
  for (const scenario of scenarios) {
    for (const route of routes) {
      for (const enforce of [false, true]) await run(cli, route, enforce, scenario)
    }
  }
  console.log('e2e-prefix: PASS')
}
