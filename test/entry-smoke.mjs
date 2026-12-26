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
const saved = standard.validate({ style: 'verbose', maxSentences: 4, liveProgress: false }).value
assert.equal(emptyValue.liveProgress.get(), true)
assert.equal(saved.liveProgress.get(), false)
assert.equal(saved.style.get(), 'verbose')
assert.equal(saved.maxSentences.get(), 4)

// The schema and the hand-rolled validator must agree on bounds; they have
// drifted apart before (schema `max(10)` vs validator `<= 100`).
for (const bad of [{ minToolCalls: 11 }, { maxSentences: 11 }, { escalateAfter: 0 }]) {
  assert.ok(standard.validate(bad).issues, `Config must reject ${JSON.stringify(bad)}`)
  assert.throws(() => core.resolveConfig(bad), `resolveConfig must reject ${JSON.stringify(bad)}`)
}

console.log('entry smoke: all assertions passed')
