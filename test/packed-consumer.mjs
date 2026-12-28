// Copied next to the disposable node_modules, outside the source package:
// bare names must resolve through the published exports, not self-references.
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const name = 'dsh-interim-narration'
const dir = join(process.cwd(), 'node_modules', name)
for (const [suffix, file] of [
  ['', 'lib/index.js'], ['/client', 'lib/client.js'],
  ['/icon', 'icon.svg'], ['/locale/zh.json', 'locale/zh.json'], ['/locale/en.json', 'locale/en.json'],
  ['/package.json', 'package.json'], ['/cordis.patch.yml', 'cordis.patch.yml'],
]) {
  assert.equal(realpathSync(require.resolve(name + suffix)), realpathSync(join(dir, file)), `wrong export: ${name + suffix}`)
}

for (const [language, title] of [['zh', '过程叙述'], ['en', 'Interim narration']]) {
  const { meta } = require(`${name}/locale/${language}.json`)
  assert.equal(meta.title, title)
  assert.match(meta.description, /\/narration\b/)
}
const icon = readFileSync(require.resolve(`${name}/icon`), 'utf8')
assert.ok(Buffer.byteLength(icon) <= 256 * 1024)
assert.match(icon, /<svg [^>]*viewBox="0 0 36 36"/)
assert.doesNotMatch(icon, /<(?:script|image|style|foreignObject|animate|text)\b|\son\w+=/i)

const manifest = require(`${name}/package.json`)
const host = await import(name)
assert.equal(host.PLUGIN, name)
assert.equal(host.VERSION, manifest.version)
assert.equal(typeof host.apply, 'function')
const config = host.Config['~standard'].validate({})
assert.equal(config.issues, undefined)
assert.equal(config.value.enabled.get(), true)

const entries = []
globalThis.window = { __ModuleLoader__: { load: entry => entries.push(entry) } }
await import(`${name}/client`)
assert.equal(entries.length, 1)
assert.equal(entries[0].id, name)
const client = entries[0].factory(id => {
  assert.equal(id, 'react')
  return {}
})
assert.equal(typeof client.apply, 'function')
assert.equal(client.__version, manifest.version)

// Both halves are now loaded from the disposable unpacked archive. Exercise
// the actual version-check protocol after an in-place update, with npm offline.
let route
const ctx = {
  effect: install => install(),
  systemPrompt: { section() {} },
  inject(services, install) { if (services.includes('webServer')) install(this) },
  webServer: { register(spec) { if (spec.path === host.META_ROUTE) route = spec } },
}
host.apply(ctx, config.value)
assert.equal(route.auth, 'required')
const file = join(dir, 'package.json')
const original = readFileSync(file)
const realFetch = globalThis.fetch
let network = 0
try {
  globalThis.fetch = async () => { network++; throw new Error('offline') }
  const events = []
  const check = client.__createVersionCheck(result => events.push(result), async url => {
    let response
    await route.handler({ method: 'GET', url }, {
      writeHead(status) { assert.equal(status, 200) },
      end(bytes) { response = { ok: true, json: async () => JSON.parse(bytes) } },
    })
    return response
  })
  const fileVersion = `${Number(manifest.version.split('.')[0]) + 1}.0.0`
  writeFileSync(file, JSON.stringify({ ...manifest, version: fileVersion }))
  await check.run()
  assert.deepEqual(events.at(-1), { kind: 'versionFilesNewer', version: host.VERSION, fileVersion })
  assert.equal(network, 0, 'no registry lookup for different local files')
  writeFileSync(file, original)
  await check.run()
  assert.equal(network, 1, 'check the current manifest again on a manual retry')
  assert.equal(events.at(-1).kind, 'failed')
  check.close()
} finally {
  globalThis.fetch = realFetch
  writeFileSync(file, original)
}
