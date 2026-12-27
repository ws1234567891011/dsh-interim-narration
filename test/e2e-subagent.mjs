// End-to-end test for the subagent narration switch: boots a temporary
// headless DSH profile against an in-process mock LLM, has the parent agent
// call the `subagent` tool, and asserts that the child request carries no
// narration section while the parent request still does. A separate probe
// verifies the parent wire projection independently of the prompt policy.
// Skips cleanly when no DSH launcher is available unless explicitly required.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '..')
const PROFILE_PREFIX = 'e2e-subagent'

function isolatedEnv(tmp) {
  // Never inherit the invoking desktop's profile, session or temp overrides.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DSH_.*|TEMP|TMP|TMPDIR)$/i.test(key)))
  return {
    ...env, DSH_HOME: path.join(tmp, 'home'), DSH_TELEMETRY_DISABLED: '1',
    TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  }
}

function findCli() {
  if (process.env.DSH_CLI) return process.env.DSH_CLI
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
    const candidates = [
      path.join(base, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
      path.join(base, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
    ]
    for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate
  }
  const command = process.platform === 'win32' ? 'cmd.exe' : 'dsh'
  const args = process.platform === 'win32' ? ['/c', 'dsh', '--version'] : ['--version']
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-narration-version-'))
  try {
    const probe = spawnSync(command, args, { cwd: tmp, env: isolatedEnv(tmp), encoding: 'utf8', timeout: 30000 })
    if (probe.status === 0 && /^\d+\.\d+/.test(String(probe.stdout ?? '').trim())) return 'dsh'
    return null
  } finally {
    removeDir(tmp)
  }
}

function runCli(cli, args, options = {}) {
  const quote = (value) => (/[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value)
  const base = {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'ignore'],
  }
  const command = process.platform === 'win32' ? `${quote(cli)} ${args.map(quote).join(' ')}` : cli
  const launch = process.platform === 'win32' ? { ...base, shell: true } : base
  const timeout = options.timeout ?? 240000
  return new Promise((resolve) => {
    const child = spawn(command, process.platform === 'win32' ? [] : args, launch)
    // Don't retain config dumps or echo CLI transcripts on failure.
    const marker = 'PARENT-OK'
    let suffix = '', sawAnswer = false
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const text = suffix + chunk
      sawAnswer ||= text.includes(marker)
      suffix = text.slice(1 - marker.length)
    })
    const timer = setTimeout(() => child.kill(), timeout)
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ status: 'spawn error' })
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, sawAnswer })
    })
  })
}

function sseChunk(object) {
  return `data: ${JSON.stringify(object)}\n\n`
}

function systemTextOf(body) {
  const messages = body?.messages
  if (!Array.isArray(messages)) return ''
  return messages.filter(message => message?.role === 'system').map(message => JSON.stringify(message.content)).join('\n')
}

// DSH can deliver a changed system section as an in-history reminder. Accept
// only instructions, not tool results or assistant prose quoting the prompt.
function instructionTexts(body) {
  return body.messages.flatMap(({ role, content }) => {
    const text = typeof content === 'string' ? content : JSON.stringify(content ?? '')
    return role === 'system' || role === 'developer' || (role === 'user' && text.includes('<system-reminder>'))
      ? [text] : []
  })
}

// A title-generation request can lack the plugin sections too. Classify by the
// request's own user task and tools, never by the property under test.
const childTask = 'Reply with exactly: CHILD-OK'
function isTask(body, task) {
  return Boolean(body?.tools?.length && body.messages?.some(message =>
    message.role === 'user' && JSON.stringify(message.content)?.includes(task)))
}

// Check the original request at the boundary, then discard all message text,
// tool arguments and results. Even trace mode only gets assertion facts.
function requestFacts(body, parentTask, opening) {
  const parent = isTask(body, parentTask)
  const child = isTask(body, childTask)
  if (!parent && !child) return { parent, child }
  const system = systemTextOf(body)
  const instructions = instructionTexts(body)
  return {
    parent, child,
    hasContract: instructions.some(text => text.includes('## 过程叙述')),
    hasWarning: instructions.some(text => text.includes('最近一轮出现过')),
    escalated: instructions.some(text => text.includes('## 过程叙述提醒') && text.includes('最近一轮出现过')),
    bothSections: system.includes('## 过程叙述（') && system.includes('## 过程叙述提醒'),
    announcePlan: system.includes('调用第一个工具之前'),
    sentenceCap: system.includes('用 1 句正文交代新进展'),
    finalGuidance: system.includes('不再重复过程'),
    toolReturned: body.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call_probe_1'),
    inspectionReturned: body.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call_probe_2'),
    openingSent: body.messages.some(m => m.role === 'assistant' && JSON.stringify(m.content)?.includes(opening)),
  }
}

/** Start an OpenAI-compatible mock that lets the parent call the subagent tool. */
async function startMock(parentTask, { opening, twoBatches }) {
  const requests = []
  const batches = [{ name: 'subagent', arguments: JSON.stringify({ description: 'probe child', prompt: childTask }) }]
  // A read-only second tool changes category without starting another child.
  if (twoBatches) batches.push({ name: 'list_agents', arguments: '{}' })
  let parentRequests = 0
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model', owned_by: 'mock' }] }))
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
    const facts = requestFacts(body, parentTask, opening)
    requests.push(facts)
    const created = Math.floor(Date.now() / 1000)
    const base = { id: `chatcmpl-mock-${requests.length}`, object: 'chat.completion.chunk', created, model: body?.model ?? 'mock-model' }
    const { parent } = facts
    if (parent) parentRequests += 1
    const tool = parent && batches[parentRequests - 1]
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (tool) {
      const note = parentRequests === 1 ? opening : ''
      if (note) {
        res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: note }, finish_reason: null }] }))
      }
      res.write(
        sseChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                ...(!note && { role: 'assistant' }),
                tool_calls: [
                  {
                    index: 0,
                    id: `call_probe_${parentRequests}`,
                    type: 'function',
                    function: tool,
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
      )
      res.write(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }))
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    const content = parent ? 'PARENT-OK' : 'CHILD-OK'
    res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }))
    res.write(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
    res.write('data: [DONE]\n\n')
    res.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: server.address().port,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function assertProgress(reportFile, { narrated, twoBatches }) {
  assert(fs.existsSync(reportFile), 'the projection probe never observed a parent event')
  const phases = fs.readFileSync(reportFile, 'utf8').trim().split('\n')
  const note = narrated ? 'narrated' : 'quiet'
  const batches = `batch:${note} result:${note}` + (twoBatches ? ' batch:quiet result:quiet' : '')
  // A later child-completion notification can cause another text-only answer.
  // Require all tool batches in the first turn, and explicit clearing thereafter.
  const timeline = new RegExp(`^start ${batches} final( final)* end( start final( final)* end)*$`)
  assert(timeline.test(phases.join(' ')), `unexpected parent projection sequence: ${phases.join(' ')}`)
}

const cli = findCli()
if (!cli) {
  if (process.env.DSH_E2E_REQUIRED === '1') throw new Error('Required DSH launcher not found')
  console.log('e2e-subagent: SKIPPED - no DSH launcher found (set DSH_CLI to a dsh launcher to run this test)')
  process.exit(0)
}

// Run the same real delegation with different narration conditions. A
// positive-only test cannot detect a reminder that fires on every tool call.
for (const scenario of [
  { name: 'missed-opening', announcePlan: true, opening: '', escalate: true, narrated: false },
  { name: 'ack-only', announcePlan: true, opening: 'OK!', escalate: true, narrated: false },
  { name: 'short-quiet', announcePlan: false, opening: '', escalate: false, narrated: false, twoBatches: true },
  { name: 'already-narrated', announcePlan: true, opening: 'Checking with a helper.', escalate: false, narrated: true },
]) {
  const started = Date.now()
  const profile = `${PROFILE_PREFIX}-${Date.now().toString(36)}`
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-narration-subagent-'))
  const env = isolatedEnv(tmp)
  const profileDir = path.join(env.DSH_HOME, 'profiles', profile)
  const logFile = path.join(tmp, 'narration.log')
  const reportFile = path.join(tmp, 'projection.log')
  const overlay = path.join(tmp, 'overlay.yml')
  let mock

  try {
    const parentTask = `Call the subagent tool once${scenario.twoBatches ? ', then call list_agents' : ''}, then reply with exactly: DONE`
    mock = await startMock(parentTask, scenario)
    console.log(`e2e-subagent: ${scenario.name} profile=${profile} mock=http://127.0.0.1:${mock.port}`)

    const created = await runCli(cli, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], {
      cwd: tmp,
      env,
      timeout: 120000,
    })
    assert(created.status === 0, `profile creation failed (exit ${created.status})`)
    assert(fs.existsSync(path.join(profileDir, 'package.json')), 'profile package.json missing')

    const pluginDest = path.join(profileDir, 'node_modules', 'dsh-interim-narration')
    fs.cpSync(path.join(ROOT, 'lib'), path.join(pluginDest, 'lib'), { recursive: true })
    for (const file of ['package.json', 'cordis.patch.yml']) fs.copyFileSync(path.join(ROOT, file), path.join(pluginDest, file))

    const probe = path.join(profileDir, 'node_modules', 'narration-progress-probe')
    fs.mkdirSync(probe)
    fs.copyFileSync(path.join(import.meta.dirname, 'projection-probe.mjs'), path.join(probe, 'index.mjs'))
    fs.writeFileSync(path.join(probe, 'package.json'), JSON.stringify({
      name: 'narration-progress-probe', private: true, type: 'module', main: 'index.mjs',
    }))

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
      `        announcePlan: ${scenario.announcePlan}`,
      '        maxSentences: 1',
      '        minToolCalls: 2',
      '        contract: compact',
      '        subagents: skip',
      '        debug: true',
      `        logFile: ${JSON.stringify(logFile)}`,
      '    - id: narration-progress-probe',
      '      name: narration-progress-probe',
      '      config:',
      `        reportFile: ${JSON.stringify(reportFile)}`,
    ].join('\n')
    fs.writeFileSync(overlay, `${yaml}\n`)

    const task = await runCli(cli, ['--profile', profile, '--patch', overlay, parentTask], {
      cwd: tmp,
      env: { ...env, MOCK_API_KEY: 'mock-key', DSH_PERMISSION_MODE: 'danger-full-access' },
    })
    assert(task.status === 0, `headless task failed (exit ${task.status})`)
    assert(task.sawAnswer, 'task output did not contain PARENT-OK')

    const childRequests = mock.requests.filter(request => request.child)
    const parentRequests = mock.requests.filter(request => request.parent)
    if (process.env.DSH_E2E_TRACE === '1') {
      for (const facts of mock.requests) console.log(facts)
      console.log('escalated assemblies:', fs.readFileSync(logFile, 'utf8').split('\n').filter(l => l.includes('reminder-escalated')).length)
    }
    assert(childRequests.length >= 1, 'the mock never received a child (subagent) chat request')
    assert(parentRequests.length >= 2, 'the parent request never continued after the tool call')
    for (const entry of childRequests) {
      assert(!entry.hasContract, 'subagent request still carries the narration contract')
      assert(!entry.hasWarning, 'subagent request still carries the escalation')
    }
    assert(parentRequests.every(entry => entry.bothSections), 'parent requests must keep both narration sections')

    const [initial, after] = parentRequests
    assert(!initial.escalated, 'no initial escalation')
    assert(initial.announcePlan === scenario.announcePlan, 'host ignored opening switch')
    assert(initial.sentenceCap, 'host ignored the one-sentence cap')
    assert(initial.finalGuidance, 'missing standalone final-answer guidance')
    assert(after.toolReturned, 'the second parent request must follow the probe tool result')
    if (scenario.twoBatches) {
      assert(!after.inspectionReturned && parentRequests[2]?.inspectionReturned, 'expected a separate list_agents round trip')
    }
    if (scenario.opening) {
      assert(after.openingSent, 'the scripted progress note must reach the next request as assistant text')
    }
    assert(after.escalated === scenario.escalate, `unexpected reminder after delegation: ${scenario.name}`)
    if (!scenario.escalate) assert(!parentRequests.some(entry => entry.escalated), 'unexpected late reminder')

    assertProgress(reportFile, scenario)
    assert(fs.existsSync(logFile), 'debug log was not written')
    const logText = fs.readFileSync(logFile, 'utf8')
    assert(/mounted order=\d+.*subagents=skip/.test(logText), 'debug log does not show subagents=skip')

    console.log(
      `e2e-subagent: PASS (${((Date.now() - started) / 1000).toFixed(1)}s) ` +
        `parentRequests=${parentRequests.length} childRequests=${childRequests.length} requests=${mock.requests.length} ` +
        `projection=delegate:0→1→${scenario.twoBatches ? 'inspect:0→1→' : ''}clear narrated=${scenario.narrated}`,
    )
  } catch (error) {
    console.error(`e2e-subagent: FAIL - ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    break
  } finally {
    await mock?.close()
    removeDir(tmp)
  }
}

/** Remove a temporary directory without ever failing the test run. */
function removeDir(target) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 })
      return
    } catch (error) {
      if (attempt === 7) {
        console.warn(`e2e-subagent: cleanup skipped for ${target} (${error instanceof Error ? error.message : String(error)})`)
        return
      }
      spawnSync(process.platform === 'win32' ? 'cmd.exe' : 'sleep', process.platform === 'win32' ? ['/c', 'timeout', '/t', '1', '/nobreak'] : ['1'])
    }
  }
}
