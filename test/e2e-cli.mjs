// Shared by the loopback-only tests. The opt-in live benchmark has its
// own launcher: it needs model credentials, whereas these tests never do.
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export function isolatedEnv(tmp, source = process.env) {
  // Allow only what the CLI and the platform launcher need. Do not inherit
  // profile/session overrides, NODE_OPTIONS, registry tokens or model keys.
  const allowed = /^(PATH|PATHEXT|SystemRoot|SystemDrive|windir|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|LANG|LC_ALL|TZ)$/i
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => allowed.test(key)))
  return {
    ...env, DSH_HOME: join(tmp, 'home'), DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: 'read-only', MOCK_API_KEY: 'mock-key',
    TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  }
}

export function installStreamProbe(profileDir, reportFile) {
  const name = 'narration-stream-probe'
  const dest = join(profileDir, 'node_modules', name)
  mkdirSync(dest)
  copyFileSync(new URL('./stream-probe.mjs', import.meta.url), join(dest, 'index.mjs'))
  writeFileSync(join(dest, 'package.json'), JSON.stringify({ name, private: true, type: 'module', main: 'index.mjs' }))
  return { id: name, name, config: { reportFile } }
}

export function removeDir(tmp) {
  // Windows can hold the last file handle after the CLI has exited. Retry
  // inside fs, not via a shell; only callers' private mkdtemp roots are used.
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  } catch (error) {
    console.warn(`e2e: temporary directory cleanup failed (${error.code ?? 'unknown'})`)
    process.exitCode = 1
  }
}

function launch(cli, args, cwd) {
  const env = isolatedEnv(cwd)
  const options = { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  if (process.platform !== 'win32' || (cli !== 'dsh' && !/\.(?:cmd|bat)$/i.test(cli))) {
    return [cli, args, options]
  }
  // Only batch launchers need cmd. DSH's installed path contains spaces.
  // Quote every argument, disable AutoRun and delayed expansion, and reject
  // expansion/syntax that cannot be passed literally to a batch script.
  const command = [cli, ...args].map(value => {
    if (/["%\r\n]/.test(value)) throw new Error('Unsupported character in DSH batch argument')
    return `"${value}"`
  }).join(' ')
  return ['cmd.exe', ['/d', '/v:off', '/s', '/c', `"${command}"`], { ...options, windowsVerbatimArguments: true }]
}

export function findCli() {
  const override = process.env.DSH_CLI
  if (override) return /[\\/]/.test(override) ? resolve(override) : override
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    for (const parent of [join(base, 'Programs'), base]) {
      const candidate = join(parent, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
      if (existsSync(candidate)) return candidate
    }
  }
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-narration-version-'))
  try {
    const [command, args, options] = launch('dsh', ['--version'], tmp)
    const probe = spawnSync(command, args, { ...options, encoding: 'utf8', timeout: 30000 })
    return probe.status === 0 && /^\d+\.\d+/.test(probe.stdout?.trim()) ? 'dsh' : null
  } finally {
    removeDir(tmp)
  }
}

// Keep serving the mock while DSH runs. Never keep a config dump, CLI error
// transcript or an entire response, even when the expected answer is absent.
export function runCli(cli, args, { cwd, marker, timeout = 240000 }) {
  const spec = launch(cli, args, cwd)
  return new Promise(resolve => {
    const child = spawn(...spec)
    let suffix = '', sawAnswer = false, timedOut = false
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (!marker || sawAnswer) return
      const text = suffix + chunk
      sawAnswer = text.includes(marker)
      suffix = sawAnswer ? '' : text.slice(Math.max(0, text.length - marker.length + 1))
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeout)
    child.once('error', () => {
      clearTimeout(timer)
      resolve({ status: 'spawn error', sawAnswer: false })
    })
    child.once('close', status => {
      clearTimeout(timer)
      resolve({ status: timedOut ? 'timeout' : status, sawAnswer })
    })
  })
}
