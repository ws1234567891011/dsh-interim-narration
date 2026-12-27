// No argument: pack the checkout into a disposable directory. In Release, test
// the exact archive that will be published, without creating another one.
import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedEnv } from './e2e-cli.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
assert.equal(manifest.name, 'dsh-interim-narration')
const files = [
  'package.json',
  'locale/en.json',
  'locale/zh.json',
  'icon.svg',
  'lib/index.js',
  'lib/core.js',
  'lib/progress.js',
  'lib/client.js',
  'lib/fold-patch.js',
  'lib/fold-patch-cli.mjs',
  'cordis.patch.yml',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'VERSIONING.md',
  'SECURITY.md',
  'screenshots.json',
  'docs/images/settings-page.png',
  'docs/images/narration-example.png',
  'docs/images/narration-flow.svg',
  'docs/images/plugin-row.png',
  'LICENSE',
]
for (const file of JSON.parse(readFileSync(path.join(root, 'screenshots.json'), 'utf8'))) {
  assert.ok(files.includes(file), `missing marketplace screenshot: ${file}`)
}

// The published manifest keeps the two extension points that make the plugin
// installable (Cordis bundle patch) and configurable in the browser (client half).
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
assert.equal(manifest.dsh?.client?.platform, 'web')
assert.ok(Array.isArray(manifest.dsh.client.inject), 'dsh.client.inject must be a list')
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-commands'), 'client half must declare the command service')
assert.ok(manifest.engines?.node, 'engines.node must be published')
assert.equal(manifest.engines.dsh, '>=0.2.1-rc.0 <0.3.0 || ^0.3.0-rc.2 || ^0.4.0-rc.1', 'keep all supported DSH lines in the top-level requirement')
assert.equal(manifest.dsh?.engines?.dsh, manifest.engines.dsh, 'keep the legacy range in sync')
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
assert.equal(lock.version, manifest.version)
assert.equal(lock.packages[''].version, manifest.version)
assert.deepEqual(lock.packages[''].engines, manifest.engines)

function pack(dir) {
  // Only the constant npm command needs a shell for npm.cmd on Windows. Keep
  // paths (including spaces) out of the command string, and skip lifecycle hooks.
  const filename = execSync('npm pack --silent --ignore-scripts', {
    cwd: root, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, npm_config_pack_destination: dir },
  }).trim()
  assert.equal(filename, `${manifest.name}-${manifest.version}.tgz`)
  assert.equal(path.basename(filename), filename)
  return path.join(dir, filename)
}

function unpack(archive, dest) {
  // Feed tar through stdin so drive letters cannot be interpreted as remote
  // hosts. Never let archive paths or links choose where to write on disk.
  const input = readFileSync(archive)
  const tar = (...args) => execFileSync('tar', args, { input, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })
  const names = tar('-tzf', '-').toString().trimEnd().split(/\r?\n/)
  assert.deepEqual(names.sort(), files.map(file => `package/${file}`).sort(), 'unexpected or missing packaged files')
  let size = 0
  for (const file of files) {
    const bytes = tar('-xOzf', '-', `package/${file}`)
    assert.ok(bytes.length && bytes.equals(readFileSync(path.join(root, file))), `archive differs from checkout: ${file}`)
    const target = path.join(dest, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, bytes, { flag: 'wx' })
    size += bytes.length
  }
  return size
}

assert.ok(process.argv.length <= 3, 'usage: node test/pack-smoke.mjs [archive.tgz]')
const temp = mkdtempSync(path.join(tmpdir(), 'narration 包-'))
try {
  const modules = path.join(temp, 'node_modules')
  const size = unpack(process.argv[2] ?? pack(temp), path.join(modules, manifest.name))
  // Only expose the peer supplied by DSH, not the checkout's node_modules.
  const peer = path.join('@deepseek-ai', 'schemastery')
  mkdirSync(path.join(modules, '@deepseek-ai'))
  symlinkSync(realpathSync(path.join(root, 'node_modules', peer)), path.join(modules, peer), 'junction')
  copyFileSync(new URL('./packed-consumer.mjs', import.meta.url), path.join(temp, 'consumer.mjs'))
  execFileSync(process.execPath, ['consumer.mjs'], {
    cwd: temp, env: isolatedEnv(temp), stdio: 'inherit', timeout: 15_000,
  })
  console.log(`pack smoke: ${files.length} files, ${size} unpacked bytes, host and client loaded from archive`)
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
}
