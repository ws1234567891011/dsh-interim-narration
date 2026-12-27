/**
 * Entry-point smoke test.
 *
 * The other suites import `lib/core.js` on purpose: it has no third-party
 * imports, so the prompt and state logic stays testable without node_modules.
 * That left the real entry — `lib/index.js`, the file the loader imports — with
 * no coverage at all, and a broken `Config` (or an unresolvable
 * `@deepseek-ai/schemastery`) would only surface inside a running DSH.
 *
 * This suite imports the entry exactly the way the loader does and asserts the
 * shape the loader relies on. It needs `devDependencies` installed; run
 * `npm install` before it when running by hand.
 */

import assert from 'node:assert/strict'
import Schema from '@deepseek-ai/schemastery'

const mod = await import('../lib/index.js')
const core = await import('../lib/core.js')

assert.equal(mod.name, 'interim-narration', 'entry must export the plugin name')
assert.deepEqual(mod.inject, ['systemPrompt'], 'entry must declare its services')
assert.equal(typeof mod.apply, 'function', 'entry must export apply')
assert.ok(mod.Config, 'entry must export a Config schema; without it the settings page is empty')

// Re-exports: the loader only needs `apply`/`Config`, but `./package.json`
// consumers and the tests rely on these being reachable from the entry.
for (const name of ['resolveConfig', 'buildPreview', 'createNarrationTracker', 'stripSystemReminders', 'detectLanguage']) {
  assert.equal(typeof mod[name], 'function', `entry must re-export ${name}`)
}

// The schema must accept an empty object (the loader passes `{}` for a row with
// no `config:` key) and hand back volatile references for the editable fields.
const standard = mod.Config['~standard']
assert.equal(typeof standard?.validate, 'function', 'Config must be a schemastery schema')

const empty = standard.validate({})
assert.equal(empty.issues, undefined, `Config.validate({}) must succeed, got ${JSON.stringify(empty.issues)}`)
const emptyValue = empty.value ?? {}

const VOLATILE_FIELDS = [
  'enabled',
  'liveProgress',
  'longWaitProgress',
  'style',
  'contract',
  'maxSentences',
  'minToolCalls',
  'language',
  'debug',
  'reportBlockers',
  'ackSteering',
  'announcePlan',
  'reminder',
  'enforce',
  'escalateAfter',
  'subagents',
]
for (const field of VOLATILE_FIELDS) {
  const ref = emptyValue[field]
  assert.equal(typeof ref?.get, 'function', `Config field ${field} must resolve to a volatile reference`)
}

// A saved value flows through the same schema the settings page writes with.
const saved = standard.validate({ style: 'verbose', maxSentences: 4, liveProgress: false, longWaitProgress: true }).value
assert.equal(emptyValue.liveProgress.get(), true)
assert.equal(emptyValue.longWaitProgress.get(), false)
assert.equal(saved.liveProgress.get(), false)
assert.equal(saved.longWaitProgress.get(), true, 'disabling the strip preserves the long wait preference')
assert.equal(saved.style.get(), 'verbose')
assert.equal(saved.maxSentences.get(), 4)

// A config that the entry accepts must not silently disable both prompt sections.
// Check the schema after a JSON round trip too: settings travel over the wire.
const restored = new Schema(JSON.parse(JSON.stringify(mod.Config.toJSON())))
for (const schema of [standard, restored['~standard']]) {
  for (const bad of [
    { minToolCalls: 11 }, { maxSentences: 11 }, { escalateAfter: 0 }, { longWaitProgress: 'on' },
    { style: 'detailed' }, { contract: 'lean' }, { subagents: 'disabled' },
    { language: '' }, { language: '  \t\n' },
  ]) {
    assert.ok(schema.validate(bad).issues, `Config must reject ${JSON.stringify(bad)}`)
    assert.throws(() => core.resolveConfig(bad), `resolveConfig must reject ${JSON.stringify(bad)}`)
  }
  for (const [field, choices] of Object.entries({
    longWaitProgress: [true, false],
    style: core.STYLES, contract: core.CONTRACTS, subagents: core.SUBAGENT_MODES,
    language: ['auto', 'zh', 'en', 'en-US', ' zh-Hans ', 'fr'],
  })) {
    for (const value of choices) {
      const result = schema.validate({ [field]: value })
      assert.equal(result.issues, undefined, `${field}: ${value}`)
      assert.equal(result.value[field].get(), value, 'valid values must stay live and unmodified')
      const config = core.resolveConfig(core.plainValues(result.value))
      assert.ok(core.buildPreview(config).text.length > 0)
    }
  }
}

console.log('entry smoke: all assertions passed')
