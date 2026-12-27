// Copied next to the disposable node_modules, outside the source package:
// bare names must resolve through the published exports, not self-references.
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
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
