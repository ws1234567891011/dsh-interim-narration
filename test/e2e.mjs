// End-to-end smoke test: boots a temporary headless DSH profile against an
// in-process mock LLM and asserts the narration section really reaches the
// model request. Local runs may skip if DSH is absent; CI requires it.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCli, isolatedEnv, removeDir, runCli } from './e2e-cli.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const PROFILE_PREFIX = 'e2e-narration'
const prompt = 'Reply with exactly: OK'

function sseChunk(object) {
  return `data: ${JSON.stringify(object)}\n\n`
}

/** Keep only assertion facts; title generation must not satisfy the test. */
function requestFacts(body) {
  if (!body?.tools?.length || !Array.isArray(body.messages) ||
      !body.messages.some(m => m?.role === 'user' && JSON.stringify(m.content)?.includes(prompt))) return null
  const system = body.messages.filter(m => m?.role === 'system')
    .map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
  return {
    systemChars: system.length,
    contract: system.includes('## 过程叙述（'),
    reminder: system.includes('## 过程叙述提醒'),
    requirement: system.includes('硬性要求'),
  }
}

async function startMock() {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'mock-model', object: 'model', owned_by: 'mock' }],
        }),
      )
      return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `no route ${req.method} ${url.pathname}` } }))
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body = null
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      body = null
    }
    requests.push(requestFacts(body))
    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-mock-${requests.length}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-model' }
    if (body?.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: base.id,
          object: 'chat.completion',
          created,
          model: base.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'MOCK-OK' }, finish_reason: 'stop' }],
        }),
      )
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'MOCK-OK' }, finish_reason: null }] }))
    res.write(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
    res.write('data: [DONE]\n\n')
    res.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    port: address.port,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const cli = findCli()
if (!cli) {
  if (process.env.DSH_E2E_REQUIRED === '1') throw new Error('Required DSH launcher not found')
  console.log('e2e: SKIPPED - no DSH launcher found (set DSH_CLI to a dsh launcher to run this test)')
  process.exit(process.exitCode ?? 0)
}

const started = Date.now()
const profile = `${PROFILE_PREFIX}-${Date.now().toString(36)}`
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-narration-e2e-'))
const profileDir = path.join(isolatedEnv(tmp).DSH_HOME, 'profiles', profile)
const logFile = path.join(tmp, 'narration.log')
const overlay = path.join(tmp, 'overlay.yml')
let mock

try {
  mock = await startMock()
  console.log(`e2e: profile=${profile} mock=http://127.0.0.1:${mock.port}`)

  const created = await runCli(cli, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], {
    cwd: tmp,
    timeout: 120000,
  })
  assert(created.status === 0, `profile creation failed (exit ${created.status})`)
  assert(fs.existsSync(path.join(profileDir, 'package.json')), 'profile package.json missing')

  const pluginDest = path.join(profileDir, 'node_modules', 'dsh-interim-narration')
  fs.cpSync(path.join(ROOT, 'lib'), path.join(pluginDest, 'lib'), { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml']) fs.copyFileSync(path.join(ROOT, file), path.join(pluginDest, file))

  const yaml = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      mock:',
    '        api: openai-completions',
    '        apiKeyEnv: MOCK_API_KEY',
    `        baseURL: http://127.0.0.1:${mock.port}/v1`,
    '        models:',
    '          - id: mock-model',
    '- id: agent-default-model',
    '  config:',
    '    provider: mock',
    '    model: mock-model',
    '- insert:',
    '    - id: dsh-interim-narration',
    '      name: dsh-interim-narration',
    '      config:',
    '        enabled: true',
    '        language: zh',
    '        debug: true',
    `        logFile: ${JSON.stringify(logFile)}`,
  ].join('\n')
  fs.writeFileSync(overlay, `${yaml}\n`)

  const task = await runCli(cli, ['--profile', profile, '--patch', overlay, prompt], {
    cwd: tmp,
    marker: 'MOCK-OK',
  })
  assert(task.status === 0, `headless task failed (exit ${task.status})`)
  assert(task.sawAnswer, 'task output did not contain MOCK-OK')

  const taskRequest = mock.requests.find(Boolean)
  assert(taskRequest, 'mock LLM never received the test task')
  assert(taskRequest.contract, 'system prompt is missing the narration contract')
  assert(taskRequest.reminder, 'system prompt is missing the reminder section')
  assert(taskRequest.requirement, 'system prompt is missing the hard requirement line')

  assert(fs.existsSync(logFile), 'debug log was not written')
  const logText = fs.readFileSync(logFile, 'utf8')
  const mount = logText.match(/mounted order=(\d+).*sectionChars=(\d+) reminderChars=(\d+)/)
  assert(mount, 'debug log does not contain a mounted line')
  assert(Number(mount[2]) > 200, `narration section looks empty (sectionChars=${mount[2]})`)

  console.log(
    `e2e: PASS (${((Date.now() - started) / 1000).toFixed(1)}s) ` +
      `systemChars=${taskRequest.systemChars} sectionChars=${mount[2]} reminderChars=${mount[3]} requests=${mock.requests.length}`,
  )
} catch (error) {
  console.error(`e2e: FAIL - ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  await mock?.close()
  removeDir(tmp)
}
