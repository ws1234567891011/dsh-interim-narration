// Measure where DSH serializes a changed reminder, not provider cache hits.
// Both APIs run the same silent, read-only tool batches. No model credentials,
// external endpoints, request logs or persistent DSH profiles are involved.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCli, isolatedEnv, removeDir, runCli } from './e2e-cli.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const batches = 5
const task = `Run ${batches} separate read-only tool batches for the narration prefix check.`
const answer = 'PREFIX-OK'
const tool = 'list_agents'
const callId = step => `call_prefix_${step}`
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Only retain digests, counts and positions from the mock boundary. The title
// generator can see the task but must never advance the scripted tool sequence.
function inspectRequest(body, responses) {
  const messages = responses ? body.input : body.messages
  if (!Array.isArray(messages) || !body.tools?.some(t => (responses ? t.name : t.function?.name) === tool)) return null
  const text = m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
  const user = messages.findIndex(m => m.role === 'user' && text(m).includes(task))
  if (user < 0) return null
  const header = [body.instructions ?? '', ...messages.slice(0, user).filter(m =>
    m.role === 'system' || m.role === 'developer').map(text)].join('\n')
  const updates = []
  // Count occurrences, not just messages: two copies can be in the same
  // reminder, or one can escape the reminder's heading entirely.
  function inspectInstruction(value, position) {
    for (const match of value.matchAll(/最近一轮出现过|进度检查：/gu)) {
      updates.push({ position, level: match[0] === '进度检查：' ? 2 : 1,
        titled: value.lastIndexOf('## 过程叙述提醒', match.index) >= 0 })
    }
  }
  inspectInstruction(body.instructions ?? '', -1)
  const returned = []
  for (const [i, m] of messages.entries()) {
    const instruction = m.role === 'system' || m.role === 'developer' ||
      (m.role === 'user' && text(m).includes('<system-reminder>'))
    if (instruction) inspectInstruction(text(m), i)
    if (responses ? m.type === 'function_call_output' : m.role === 'tool') {
      const id = responses ? m.call_id : m.tool_call_id
      if (id?.startsWith('call_prefix_')) returned.push(id)
    }
  }
  return {
    updates, returned, parts: messages.map(digest),
    prefix: digest([body.instructions, body.tools]),
    sections: header.includes('## 过程叙述（') && header.includes('## 过程叙述提醒'),
  }
}

function completionsStream(res, step, invoke) {
  const base = { id: `chatcmpl-${step}`, object: 'chat.completion.chunk', model: 'mock-model', created: 1 }
  const send = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ ...base,
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`)
  const tool_calls = [{ index: 0, type: 'function', id: callId(step), function: { name: tool, arguments: '{}' } }]
  send({ role: 'assistant', ...(invoke ? { tool_calls } : { content: answer }) }, null)
  send({}, invoke ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
}

function responsesStream(res, step, invoke) {
  let seq = 0
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`)
  const response = { id: `resp_${step}`, object: 'response', model: 'mock-model', created_at: 1 }
  send('response.created', { response: { ...response, status: 'in_progress', output: [] } })
  const item = invoke
    ? { type: 'function_call', id: `fc_${step}`, call_id: callId(step), name: tool, arguments: '' }
    : { type: 'message', id: `msg_${step}`, role: 'assistant', content: [] }
  const where = { output_index: 0, item_id: item.id }
  send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } })
  if (invoke) {
    send('response.function_call_arguments.delta', { ...where, delta: '{}' })
    send('response.function_call_arguments.done', { ...where, arguments: '{}' })
    item.arguments = '{}'
  } else {
    const part = { type: 'output_text', text: '', annotations: [] }
    send('response.content_part.added', { ...where, content_index: 0, part })
    send('response.output_text.delta', { ...where, content_index: 0, delta: answer })
    send('response.output_text.done', { ...where, content_index: 0, text: answer })
    part.text = answer
    send('response.content_part.done', { ...where, content_index: 0, part })
    item.content.push(part)
  }
  item.status = 'completed'
  send('response.output_item.done', { output_index: 0, item })
  send('response.completed', { response: { ...response, status: 'completed', output: [item] } })
  res.end()
}

async function run(cli, api, enforce) {
  const responses = api === 'openai-responses'
  const facts = []
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== (responses ? '/v1/responses' : '/v1/chat/completions')) {
      res.writeHead(404).end()
      return
    }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const entry = inspectRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')), responses)
      if (entry) facts.push(entry)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const stream = responses ? responsesStream : completionsStream
      stream(res, facts.length, entry !== null && facts.length <= batches)
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-narration-prefix-'))
  const profile = 'narration-prefix'
  const label = `${api} enforce=${enforce}`
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const init = await runCli(cli, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], { cwd: tmp })
    assert.equal(init.status, 0, `${label}: profile creation failed`)
    const dest = path.join(isolatedEnv(tmp).DSH_HOME, 'profiles', profile, 'node_modules', 'dsh-interim-narration')
    fs.cpSync(path.join(root, 'lib'), path.join(dest, 'lib'), { recursive: true })
    for (const file of ['package.json', 'cordis.patch.yml']) fs.copyFileSync(path.join(root, file), path.join(dest, file))
    const overlay = path.join(tmp, 'prefix.yml')
    const mock = { api, apiKeyEnv: 'MOCK_API_KEY', baseURL: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: 'mock-model' }] }
    fs.writeFileSync(overlay, JSON.stringify([
      { id: 'llm-pi-ai', config: { providers: { mock } } },
      { id: 'agent-default-model', config: { provider: 'mock', model: 'mock-model' } },
      { insert: [{ id: 'dsh-interim-narration', name: 'dsh-interim-narration', config: { language: 'zh', enforce } }] },
    ]))
    const result = await runCli(cli, ['--profile', profile, '--patch', overlay, task], { cwd: tmp, marker: answer })
    assert.equal(result.status, 0, `${label}: CLI failed after ${facts.length} main requests`)
    assert.ok(result.sawAnswer, `${label}: missing final answer`)
    assert.equal(facts.length, batches + 1, `${label}: expected one request per batch, then an answer`)
    for (const [index, current] of facts.entries()) {
      assert.ok(current.sections, `${label}: missing initial plugin sections`)
      assert.deepEqual(current.returned, Array.from({ length: index }, (_, i) => callId(i + 1)), `${label}: missing tool round trip`)
      const previous = facts[index - 1]
      if (previous) {
        const changed = previous.parts.findIndex((hash, i) => current.parts[i] !== hash)
        console.log(`prefix: ${label} step=${index + 1} unchanged=${changed < 0 ? previous.parts.length : changed}/${previous.parts.length} updates=${current.updates.length}`)
        assert.ok(previous.prefix === current.prefix, `${label}: instructions or tool definitions changed`)
        assert.equal(changed, -1, `${label}: previously sent message changed`)
      }
      const expected = !enforce || index === 0 ? [] : index < 4 ? [1] : [1, 2]
      assert.deepEqual(current.updates.map(u => u.level), expected, `${label}: unexpected reminder at request ${index + 1}`)
      for (const update of current.updates) {
        assert.ok(update.titled, `${label}: extra line outside the reminder`)
        const prior = facts[update.level === 1 ? 0 : 3]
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
  for (const api of ['openai-completions', 'openai-responses']) {
    for (const enforce of [false, true]) await run(cli, api, enforce)
  }
  console.log('e2e-prefix: PASS')
}
