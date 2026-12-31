// Opt-in only. Uses the caller's trusted, model-only DSH overlay, not the
// desktop profile. No prompts, keys, tool arguments or transcripts in output.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { answerMatches, summarise, totals } from './metrics.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const [mode, overlay, selection = 'paired'] = process.argv.slice(2)
const variants = { paired: ['off', 'full'], compact: ['compact'], all: ['off', 'full', 'compact'] }
if (mode !== '--live' || !overlay || !existsSync(overlay) || !Object.hasOwn(variants, selection)) {
  throw new Error('This benchmark uses model quota. Supply --live <trusted model-only overlay.yml> [paired|compact|all] explicitly.')
}
const modelPatch = resolve(overlay)
const desktop = process.platform === 'win32' && !process.env.DSH_CLI && process.env.DSH_NODE_EXECUTABLE
const cli = desktop || process.env.DSH_CLI || 'dsh'
const prefix = desktop ? ['--expose-internals', join(dirname(desktop), 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')] : []
const tasks = [
  ['direct', '不用工具，17 加 25 是多少？最终答案只写阿拉伯数字。', '42', 0],
  ['single', '帮我查一下 Q7 的交付地点。最终答案只写地点名。', '榆林仓', 1],
  ['payment', '核对 A1 的应付和所有实际到账款，最终还差多少元？最终答案只写阿拉伯数字，不带单位。', '10', 4],
  ['stock', '从 R2 开始核查最新库存和质检结果，最终能发货多少箱？最终答案只写阿拉伯数字，不带单位。', '39', 3],
]
const home = mkdtempSync(join(tmpdir(), 'dsh-narration-paired-'))
const env = { ...process.env, DSH_HOME: home, DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_DISABLED: '1' }
if (desktop) env.ELECTRON_RUN_AS_NODE = '1'
const profile = 'headless'
const sandbox = join(home, 'work')
const modules = join(home, 'profiles', profile, 'node_modules')
const patch = join(home, 'trial.yml')
const counts = join(sandbox, 'counts.json')

function run(task) {
  const args = task ? ['--patch', modelPatch, '--patch', patch, '--permission-mode', 'read-only', '--approval-policy', 'never', '--json', '-'] : ['--dump-config']
  return new Promise((done, fail) => {
    const child = spawn(cli, [...prefix, '--profile', profile, ...args], { cwd: sandbox, env, windowsHide: true })
    const usage = []
    let final, problem
    const abort = reason => { problem = reason; child.kill() }
    const timeout = setTimeout(() => abort('timeout'), 90000)
    child.on('error', () => { clearTimeout(timeout); fail(new Error('Could not start DSH CLI')) })
    child.stdin.on('error', () => {})
    child.stdin.end(task ?? '')
    let errors = ''
    child.stderr.on('data', bytes => { errors = (errors + bytes).slice(-4096) })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (!task || problem) return
      let e
      try { e = JSON.parse(line) } catch { return }
      if (e.type === 'status' && e.phase === 'step_end') usage.push(e.usage)
      if (e.type === 'status' && e.phase === 'step_start' && e.step > 6) abort('step limit')
      if (e.type === 'tool_call' && e.tool !== 'lookup_record') abort('unexpected tool')
      if (e.type === 'final') final = e
    })
    child.on('close', code => {
      clearTimeout(timeout)
      if (problem || code !== 0 || /did not activate|import failed/i.test(errors) || (task && final?.reason?.kind !== 'completed')) {
        // Provider error codes and stderr can contain arbitrary private data.
        const known = ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'UNKNOWN_MODEL', 'NO_ADAPTER', 'RATE_LIMIT']
        const diagnostic = known.find(value => value === final?.reason?.error?.code)
        fail(new Error(`DSH run rejected: ${problem ?? diagnostic ?? 'check CLI and profile'} (exit ${code})`))
      } else done({ answer: final?.text, usage: totals(usage), steps: usage.length })
    })
  })
}

try {
  mkdirSync(sandbox)
  await run()
  if (!existsSync(join(dirname(modules), 'package.json'))) throw new Error('Isolated profile not created')
  const plugin = join(modules, 'dsh-interim-narration')
  const probe = join(modules, 'narration-eval-probe')
  mkdirSync(plugin, { recursive: true })
  mkdirSync(probe)
  for (const file of ['lib', 'package.json', 'cordis.patch.yml']) cpSync(join(root, file), join(plugin, file), { recursive: true })
  for (const file of ['probe.mjs', 'metrics.mjs', 'admission.mjs']) cpSync(join(here, file), join(probe, file))
  cpSync(join(here, '..', 'stream-probe.mjs'), join(probe, 'stream-probe.mjs'))
  writeFileSync(join(probe, 'package.json'), JSON.stringify({ name: 'narration-eval-probe', type: 'module', main: 'probe.mjs' }))
  const names = variants[selection]
  const arms = Object.fromEntries(names.map(name => [name, []]))
  let baseline
  for (const [i, [id, task, expected, requiredCalls]] of tasks.entries()) {
    // Rotate order to avoid always running the same condition first.
    const offset = i % names.length
    for (const arm of [...names.slice(offset), ...names.slice(0, offset)]) {
      writeFileSync(patch, [
        '- id: tool-registry-native', '  config:', '    allow: [lookup_record]',
        ...['session-title-llm', 'skill-filesystem', 'agent-instructions', 'tool-web'].flatMap(key => [`- id: ${key}`, '  disabled: true']),
        '- insert:', '    - id: narration-eval-probe', '      name: narration-eval-probe',
        '      config:', `        arm: ${arm}`,
        '    - id: dsh-interim-narration', '      name: dsh-interim-narration',
        '      config:', `        enabled: ${arm !== 'off'}`, '        language: zh',
        `        contract: ${arm === 'compact' ? 'compact' : 'full'}`, '',
      ].join('\n'))
      writeFileSync(counts, 'null')
      const { answer, usage, steps } = await run(task)
      const { counts: recorded, key } = JSON.parse(readFileSync(counts, 'utf8')) ?? {}
      if (!recorded || !key || recorded.commits !== steps) throw new Error(`Unverified DSH requests or step count: ${id}/${arm}`)
      baseline ??= key
      if (key !== baseline) throw new Error(`Inconsistent model settings or tools: ${id}/${arm}`)
      if (!answer?.trim()) throw new Error('Missing final answer')
      const row = { id, arm, ...recorded, answerMatch: answerMatches(answer, expected), requiredCalls, steps, ...usage }
      arms[arm].push(row)
      console.log(JSON.stringify(row))
    }
  }
  const report = Object.fromEntries(names.map(name => [name, summarise(arms[name])]))
  for (const name of names) {
    const base = report.off?.totalTokens
    const value = report[name].totalTokens
    report[name].deltaTokens = Number.isFinite(base) && Number.isFinite(value) ? value - base : null
  }
  console.log(JSON.stringify(report))
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
