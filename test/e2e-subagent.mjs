// End-to-end test for the subagent narration switch: boots a temporary
// headless DSH profile against an in-process mock LLM, has the parent agent
// delegate to a child and checks both skip and inherit at the mock boundary.
// A separate probe verifies the parent wire projection independently of the
// prompt policy, including while the child makes a tool call of its own.
// Skips cleanly when no DSH launcher is available unless explicitly required.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCli, installStreamProbe, isolatedEnv, removeDir, runCli } from './e2e-cli.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const PROFILE_PREFIX = 'e2e-subagent'
const reasoningMarker = 'SYNTHETIC_REASONING_PROBE_74BC'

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
const lookupTask = 'Call list_agents once, then reply with exactly: CHILD-OK'
const childNote = 'I will check which agents are available.'
function isTask(body, task) {
  return Boolean(body?.tools?.length && body.messages?.some(message =>
    message.role === 'user' && JSON.stringify(message.content)?.includes(task)))
}

// Check public Completions content only, never provider replay metadata or
// reasoning_content. A correct adapter can replay reasoning separately.
function includesText({ content }, marker) {
  return typeof content === 'string' ? content.includes(marker)
    : Array.isArray(content) && content.some(part => part.type === 'text' && part.text?.includes(marker))
}

// Check the original request at the boundary, then discard all message text,
// tool arguments and results. Even trace mode only gets assertion facts.
function requestFacts(body, parentTask, opening) {
  const parent = isTask(body, parentTask)
  const child = !parent && (isTask(body, childTask) || isTask(body, lookupTask))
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
    childReturned: body.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call_child_lookup'),
    childSpoke: body.messages.some(m => m.role === 'assistant' && includesText(m, childNote)),
    canInspect: body.tools.some(t => t.function?.name === 'list_agents'),
    openingSent: Boolean(opening) && body.messages.some(m => m.role === 'assistant' && includesText(m, opening)),
    exposedReasoning: body.messages.some(m => m.role !== 'tool' && includesText(m, reasoningMarker)),
  }
}

/** Start an OpenAI-compatible mock that lets the parent call the subagent tool. */
async function startMock(parentTask, { opening, inspection, reasoning, childLookup }) {
  const requests = []
  const delegate = {
    id: 'call_probe_1', function: { name: 'subagent', arguments: JSON.stringify({
      description: 'probe child', prompt: childLookup ? lookupTask : childTask,
    }) },
  }
  // Change category without starting another child. Keep the same call IDs
  // whether both calls share an assistant message or use consecutive steps.
  const inspect = { id: 'call_probe_2', function: { name: 'list_agents', arguments: '{}' } }
  const batches = [[delegate]]
  if (inspection === 'same') batches[0].push(inspect)
  if (inspection === 'next') batches.push([inspect])
  let parentRequests = 0
  let childRequests = 0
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
    const { parent, child } = facts
    if (parent) parentRequests += 1
    if (child) childRequests += 1
    const childBatch = child && childLookup && childRequests === 1
    const batch = childBatch ? [{ ...inspect, id: 'call_child_lookup' }] : parent && batches[parentRequests - 1]
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (batch) {
      const deltas = []
      if (parent && parentRequests === 1 && reasoning) deltas.push({ reasoning_content: reasoningMarker })
      if (parent && parentRequests === 1 && opening) deltas.push({ content: opening })
      if (childBatch && childLookup === 'narrated') deltas.push({ content: childNote })
      for (const [index, call] of batch.entries()) {
        deltas.push({ tool_calls: [{ index, type: 'function', ...call }] })
      }
      deltas[0].role = 'assistant'
      for (const delta of deltas) {
        res.write(sseChunk({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }))
      }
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

function assertProgress(reportFile, { narrated, inspection, reasoning, opening }) {
  assert(fs.existsSync(reportFile), 'the projection probe never observed a parent event')
  const phases = fs.readFileSync(reportFile, 'utf8').trim().split('\n')
  const note = narrated ? 'narrated' : 'quiet'
  // Verify host block order even on Completions, where replay can put text
  // and calls into different fields of the same JSON object, losing order.
  const blocks = `:${opening ? 'before' : 'none'}${reasoning ? ':reasoning' : ''}`
  const partial = inspection === 'same' ? ` partial:${note}` : ''
  const next = inspection === 'next' ? ' batch:quiet:none result:quiet' : ''
  const batches = `batch:${note}${blocks}${partial} result:${note}${next}`
  // A later child-completion notification can cause another text-only answer.
  // Require all tool batches in the first turn, and explicit clearing thereafter.
  const timeline = new RegExp(`^start ${batches} final( final)* end( start final( final)* end)*$`)
  assert(timeline.test(phases.join(' ')), `unexpected parent projection sequence: ${phases.join(' ')}`)
}

const cli = findCli()
if (!cli) {
  if (process.env.DSH_E2E_REQUIRED === '1') throw new Error('Required DSH launcher not found')
  console.log('e2e-subagent: SKIPPED - no DSH launcher found (set DSH_CLI to a dsh launcher to run this test)')
  process.exit(process.exitCode ?? 0)
}

// Run the same real delegation with different narration conditions. A
// positive-only test cannot detect a reminder that fires on every tool call.
for (const scenario of [
  // Opposite outcomes expose a counter shared across sessions. Omit the
  // setting in the first case so it also exercises the real schema default.
  { name: 'default-quiet-child', announcePlan: true, opening: 'Checking with a helper.', escalate: false,
    narrated: true, childLookup: 'silent' },
  { name: 'inherit-speaking-child', announcePlan: true, opening: '', escalate: true,
    narrated: false, childLookup: 'narrated', subagents: 'inherit' },
  { name: 'skip-quiet-child', announcePlan: true, opening: 'Checking with a helper.', escalate: false,
    narrated: true, childLookup: 'silent', subagents: 'skip' },
  { name: 'reasoning-only', announcePlan: true, reasoning: true, opening: '', escalate: true, narrated: false },
  { name: 'reasoning-and-text', announcePlan: true, reasoning: true, opening: 'Checking with a helper.', escalate: false, narrated: true },
  { name: 'missed-opening', announcePlan: true, opening: '', escalate: true, narrated: false },
  { name: 'ack-only', announcePlan: true, opening: 'OK!', escalate: true, narrated: false },
  { name: 'filler-only', announcePlan: true, opening: 'OK, now the next part.', escalate: true, narrated: false },
  { name: 'emoji-and-transition', announcePlan: true, opening: '好的 👍，继续。', escalate: true, narrated: false },
  { name: 'waiting-only', announcePlan: true, opening: '好的，稍等一下。', escalate: true, narrated: false, inspection: 'same' },
  { name: 'formatted-wait', announcePlan: true, opening: '**One moment**, please.', escalate: true, narrated: false, inspection: 'same' },
  { name: 'literal-status', announcePlan: true, opening: '`Please wait`', escalate: false, narrated: true },
  { name: 'update-after-wait', announcePlan: true, opening: 'One moment, please. Checking item 2.', escalate: false, narrated: true },
  { name: 'short-quiet', announcePlan: false, opening: '', escalate: false, narrated: false, inspection: 'next' },
  { name: 'mixed-quiet', announcePlan: false, opening: '', escalate: false, narrated: false, inspection: 'same' },
  { name: 'already-narrated', announcePlan: true, opening: 'Checking with a helper.', escalate: false, narrated: true },
  { name: 'mixed-narrated', announcePlan: true, opening: 'Checking with a helper.', escalate: false,
    narrated: true, inspection: 'same', longWaitProgress: true },
]) {
  const started = Date.now()
  const profile = `${PROFILE_PREFIX}-${Date.now().toString(36)}`
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-narration-subagent-'))
  const profileDir = path.join(isolatedEnv(tmp).DSH_HOME, 'profiles', profile)
  const logFile = path.join(tmp, 'narration.log')
  const reportFile = path.join(tmp, 'projection.log')
  const overlay = path.join(tmp, 'overlay.yml')
  let mock

  try {
    const inspection = scenario.inspection === 'next' ? ', then call list_agents'
      : scenario.inspection === 'same' ? ' and call list_agents in the same batch' : ''
    const parentTask = `Call the subagent tool once${inspection}, then reply with exactly: DONE`
    mock = await startMock(parentTask, scenario)
    console.log(`e2e-subagent: ${scenario.name} profile=${profile} mock=http://127.0.0.1:${mock.port}`)

    const created = await runCli(cli, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config'], {
      cwd: tmp,
      timeout: 120000,
    })
    assert(created.status === 0, `profile creation failed (exit ${created.status})`)
    assert(fs.existsSync(path.join(profileDir, 'package.json')), 'profile package.json missing')

    const pluginDest = path.join(profileDir, 'node_modules', 'dsh-interim-narration')
    fs.cpSync(path.join(ROOT, 'lib'), path.join(pluginDest, 'lib'), { recursive: true })
    for (const file of ['package.json', 'cordis.patch.yml']) fs.copyFileSync(path.join(ROOT, file), path.join(pluginDest, file))

    const probe = path.join(profileDir, 'node_modules', 'narration-progress-probe')
    fs.mkdirSync(probe)
    fs.copyFileSync(new URL('./projection-probe.mjs', import.meta.url), path.join(probe, 'index.mjs'))
    fs.writeFileSync(path.join(probe, 'package.json'), JSON.stringify({
      name: 'narration-progress-probe', private: true, type: 'module', main: 'index.mjs',
    }))

    const trace = path.join(tmp, 'stream.log')
    const streamProbe = installStreamProbe(profileDir, trace)
    const mode = scenario.childLookup ? scenario.subagents : 'skip'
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
      ...(scenario.longWaitProgress ? ['        longWaitProgress: true'] : []),
      '        language: zh',
      `        announcePlan: ${scenario.announcePlan}`,
      '        maxSentences: 1',
      '        minToolCalls: 2',
      '        contract: compact',
      ...(mode ? [`        subagents: ${mode}`] : []),
      '        debug: true',
      `        logFile: ${JSON.stringify(logFile)}`,
      '    - id: narration-progress-probe',
      '      name: narration-progress-probe',
      '      config:',
      `        reportFile: ${JSON.stringify(reportFile)}`,
      `    - ${JSON.stringify(streamProbe)}`,
    ].join('\n')
    fs.writeFileSync(overlay, `${yaml}\n`)

    const task = await runCli(cli, ['--profile', profile, '--patch', overlay, parentTask], {
      cwd: tmp,
      marker: 'PARENT-OK',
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
    assert(!mock.requests.some(entry => entry.exposedReasoning), 'synthetic reasoning leaked into public request text')
    if (mode === 'skip') {
      for (const entry of childRequests) {
        assert(!entry.hasContract, 'skipped child received narration instructions')
        assert(!entry.hasWarning, 'skipped child received an escalation')
      }
    } else {
      assert(childRequests.every(entry => entry.bothSections && entry.announcePlan && entry.sentenceCap && entry.finalGuidance),
        'child did not inherit the actual parent prompt settings')
    }
    if (scenario.childLookup) {
      const [firstChild, nextChild] = childRequests
      assert(childRequests.length === 2 && firstChild.canInspect && !firstChild.childReturned && nextChild.childReturned,
        'expected a single child lookup followed by its result')
      assert(!firstChild.hasWarning, 'child inherited a parent escalation')
      assert(nextChild.childSpoke === (scenario.childLookup === 'narrated'), 'child public note replay mismatch')
      assert(nextChild.escalated === (mode !== 'skip' && scenario.childLookup === 'silent'), 'wrong child escalation')
      assert(!parentRequests.some(entry => entry.childReturned || entry.childSpoke), 'child history escaped into parent')
    }
    assert(parentRequests.every(entry => entry.bothSections), 'parent requests must keep both narration sections')

    const [initial, after] = parentRequests
    assert(!initial.escalated, 'no initial escalation')
    assert(initial.announcePlan === scenario.announcePlan, 'host ignored opening switch')
    assert(initial.sentenceCap, 'host ignored the one-sentence cap')
    assert(initial.finalGuidance, 'missing standalone final-answer guidance')
    assert(after.toolReturned, 'the second parent request must follow the probe tool result')
    if (scenario.inspection === 'next') {
      assert(!after.inspectionReturned && parentRequests[2]?.inspectionReturned, 'expected a separate list_agents round trip')
    } else if (scenario.inspection === 'same') {
      assert(after.inspectionReturned, 'both tool results must reach the same second parent request')
    }
    if (scenario.opening) {
      assert(after.openingSent, 'the scripted progress note must reach the next request as assistant text')
    }
    assert(after.escalated === scenario.escalate, `unexpected reminder after delegation: ${scenario.name}`)
    if (!scenario.escalate) assert(!parentRequests.some(entry => entry.escalated), 'unexpected late reminder')

    assertProgress(reportFile, scenario)
    // Child completion can wake the parent for a second final reply, but
    // no child output or reasoning may be mistaken for the opening note.
    const first = (scenario.opening ? 'T' : '') + (scenario.inspection === 'same' ? 'CC' : 'C')
    const next = scenario.inspection === 'next' ? ' C/C' : ''
    const frames = fs.readFileSync(trace, 'utf8').trim().split('\n').join(' ')
    assert(new RegExp(`^${first}/${first}${next}( T/T)+$`).test(frames), `unexpected live/committed order: ${frames}`)
    assert(fs.existsSync(logFile), 'debug log was not written')
    const logText = fs.readFileSync(logFile, 'utf8')
    assert(logText.includes(`subagents=${mode ?? 'inherit'} `), 'debug log does not show expected child mode')
    assert(!logText.includes(reasoningMarker), 'synthetic reasoning leaked into the debug log')

    const projection = scenario.inspection === 'same' ? 'delegate+inspect:0→1→2'
      : scenario.inspection === 'next' ? 'delegate:0→1→inspect:0→1' : 'delegate:0→1'
    console.log(
      `e2e-subagent: PASS (${((Date.now() - started) / 1000).toFixed(1)}s) ` +
        `parentRequests=${parentRequests.length} childRequests=${childRequests.length} requests=${mock.requests.length} ` +
        `projection=${projection}→clear narrated=${scenario.narrated}`,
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
