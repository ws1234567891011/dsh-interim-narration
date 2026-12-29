// Smoke test for the browser half: verify the bundle advertises the right
// module id, survives factory evaluation, and registers the row-config page
// plus the top-level Settings section while the settings namespace is served.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildPreview as hostBuildPreview, resolveConfig as hostResolveConfig, PLUGIN, readLatestVersion } from '../lib/core.js'
import { PROGRESS_KEY, progressProjection, inspectStep } from '../lib/progress.js'
import { waits, updates } from './wait-notes.mjs'

const clientPath = new URL('../lib/client.js', import.meta.url)
const source = readFileSync(clientPath, 'utf8')
assert.ok(source.includes('window.__ModuleLoader__.load('), 'client bundle must be a ModuleLoader bundle')

const loaded = []
globalThis.window = {
  __ModuleLoader__: {
    load: (entry) => loaded.push(entry),
  },
}

await import(clientPath.href)

assert.equal(loaded.length, 1, 'bundle must call ModuleLoader.load exactly once')
const entry = loaded[0]
assert.equal(entry.id, 'dsh-interim-narration')
assert.equal(typeof entry.factory, 'function')

const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('Fragment'),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useSyncExternalStore: (_subscribe, read) => read(),
}
const moduleExports = entry.factory((name) => {
  if (name === 'react') return react
  throw new Error(`unexpected client require: ${name}`)
})
assert.equal(typeof moduleExports.apply, 'function')
assert.deepEqual(moduleExports.inject, ['slots', 'locale', 'configForms'])

// --- fake browser context -------------------------------------------------
const calls = []
const snapshot = {
  status: 'ready',
  writable: true,
  revision: 3,
  value: {
    enabled: true,
    liveProgress: true,
    longWaitProgress: false,
    style: 'standard',
    contract: 'full',
    maxSentences: 0,
    minToolCalls: 2,
    language: 'auto',
    debug: false,
    reportBlockers: true,
    ackSteering: true,
    announcePlan: true,
    reminder: true,
    enforce: true,
    escalateAfter: 1,
    subagents: 'inherit',
  },
  base: null,
  user: null,
}
const scope = {
  getSnapshot: () => snapshot,
  subscribe: () => () => {},
  mutate: async (ops, revision) => calls.push(['mutate', ops, revision]),
}

// The Chat display namespace (`ui-chat`) is a separate form with its own
// snapshot; the display block reads and writes it only on user action.
const chatSnapshot = {
  status: 'ready',
  writable: true,
  revision: 7,
  value: { transcriptView: 'standard', collapseTiming: 'next-input', foldedReplies: 'all', performanceUsage: 'detailed' },
}
const chatScope = {
  getSnapshot: () => chatSnapshot,
  subscribe: () => () => {},
  mutate: async (ops, revision) => calls.push(['chat-mutate', ops, revision]),
}

// The Settings mirror contains the serialized schema, not just overrides. A
// reference can be zero. Resolve the designated root, not an arbitrary dict.
function chatSchema(replies) {
  return { uid: 7, refs: {
    0: { type: 'string' }, 1: { type: 'string' }, 2: { type: 'string' },
    3: { type: 'object', dict: { foldedReplies: 0 } },
    7: { type: 'object', dict: { transcriptView: 1, collapseTiming: 2, ...(replies ? { foldedReplies: 0 } : {}) } },
  } }
}
const chatView = { ns: 'ui-chat', revision: 7, schema: chatSchema(true) }
const mirrorState = { status: 'ready', error: null, view: { writable: true, namespaces: [
  { ns: 'unrelated', revision: 7, schema: chatSchema(true) }, chatView, { ns: PLUGIN, ...snapshot },
] } }
const mirrorListeners = new Set()
const mirror = {
  getSnapshot: () => mirrorState,
  subscribe(listener) { mirrorListeners.add(listener); return () => mirrorListeners.delete(listener) },
}

const registered = {}
let messages
const commandRegistrations = []
const commandUi = {
  register: (contribution) => {
    commandRegistrations.push(contribution)
    calls.push(['command.register', contribution.name])
    return () => {}
  },
  decorate: () => () => {},
}
const ctx = {
  get: name => name === 'connection' ? { isLoopback: true } : undefined,
  effect: (fn, label) => {
    calls.push(['effect', label])
    const dispose = fn()
    return () => (typeof dispose === 'function' ? dispose() : undefined)
  },
  inject: (names, cb) => {
    calls.push(['inject', names])
    const available = { commandUi }
    if (names.every((name) => available[name])) {
      // Mirror cordis: the callback receives a child context that inherits the
      // parent's methods and only adds service lookups for the injected names.
      const child = Object.create(ctx)
      child.get = (name) => available[name]
      cb(child)
    }
  },
  locale: {
    bind: (ns) => (key, params) => `${ns}.${key}${params ? JSON.stringify(params) : ''}`,
    register: (ns, dict) => {
      if (ns === 'interimNarration') messages = dict
      calls.push(['locale.register', ns, Object.keys(dict)])
      return () => {}
    },
  },
  configForms: {
    describe: () => mirror,
    get: (ns) => {
      calls.push(['configForms.get', ns])
      return ns === 'ui-chat' ? chatScope : scope
    },
    whileServed: (namespaces, register) => {
      calls.push(['whileServed', namespaces])
      return register()
    },
  },
  slots: {
    inject: (name, cb) => {
      calls.push(['slots.inject', name])
      return cb()
    },
    register: (options, Component) => {
      registered[options.key ?? options.name] = { options, Component }
      calls.push(['slots.register', options.name, options.key])
      return () => {}
    },
  },
}

// The local Desktop surface owns the Host; a loopback URL alone may be a
// port forward. Keep the test marker scoped to plugin activation.
function mountDesktop(context) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'dshDesktop')
  try {
    if (!prior) Object.defineProperty(globalThis, 'dshDesktop', { configurable: true, value: {} })
    moduleExports.apply(context)
  } finally {
    if (!prior) delete globalThis.dshDesktop
  }
}
mountDesktop(ctx)

assert.ok(calls.some(([k, ns]) => k === 'locale.register' && ns === 'interimNarration'))
assert.ok(calls.some(([k, namespaces]) => k === 'whileServed' && namespaces.includes('dsh-interim-narration')))
assert.ok(calls.some(([k, ns]) => k === 'configForms.get' && ns === 'ui-chat'), 'display block must bind ui-chat')
assert.ok(calls.some(([k, name, key]) => k === 'slots.register' && name === 'plugins.row.config' && key === 'dsh-interim-narration#dsh-interim-narration'))

const page = registered['dsh-interim-narration#dsh-interim-narration']
assert.ok(page, 'row config page must be registered')
assert.equal(page.options.order, 40)
assert.equal(page.options.locale, 'interimNarration')

// v0.10.0: the same page is also a top-level Settings section.
assert.ok(calls.some(([k, name]) => k === 'slots.inject' && name === 'settings.section'))
const section = registered['settings.section']
assert.ok(section, 'settings section must be registered')
assert.equal(section.options.id, 'interim-narration', 'settings section id must be stable')
assert.equal(section.options.order, 22, 'settings section must sit right after the built-in pages')
assert.equal(section.options.locale, 'interimNarration')
const sectionNode = section.Component({ view: 'page', t: (key) => key })
assert.ok(sectionNode && typeof sectionNode.type === 'function', 'settings section must render the settings page')
assert.equal(sectionNode.type(sectionNode.props).type, 'div', 'settings section must render a container')

// The sidebar panel host does not scroll the panel; the page must do it.
const mainPanel = registered['interim-narration']
assert.ok(mainPanel && mainPanel.options.name === 'main', 'main panel must be registered under the stable id')
const mainNode = mainPanel.Component({ t: (key) => key })
const mainPage = mainNode.type(mainNode.props)
assert.equal(mainPage.props.style.overflowY, 'auto', 'sidebar panel must be its own scroll container')
assert.equal(mainPage.props.style.height, '100%', 'sidebar panel must fill the host height')
assert.equal(mainPage.props.style.boxSizing, 'border-box')

// Sidebar entry: the page can also live as its own panel.
assert.ok(
  calls.some(
    ([k, name, key]) => k === 'slots.register' && name === 'main' && key === 'interim-narration',
  ),
  'main panel must be registered under the stable id',
)
const sidebar = registered['sidebar.panellist']
assert.ok(sidebar, 'sidebar entry must be registered when the slot exists')
assert.equal(sidebar.options.id, 'interim-narration')
assert.equal(sidebar.options.locale, 'interimNarration')
const row = sidebar.Component({ size: 16 })
assert.equal(typeof row.type, 'function', 'sidebar row renders the icon component')
const icon = row.type({ size: 16 })
assert.equal(icon.type, 'svg', 'sidebar row must render an icon')

const summary = page.Component({ view: 'summary', t: (key) => key })
assert.ok(summary, 'summary view must render something')

const rendered = page.Component({ view: 'page', t: (key) => key, scope, chatScope })
assert.ok(rendered && typeof rendered.type === 'function', 'page view must render the settings component')
const container = rendered.type(rendered.props)
assert.equal(container.type, 'div', 'settings component must render a container element')

// The default dark theme turns the brand fill nearly white. Check each entry
// point, not a separate palette that could drift from the actual controls.
for (const surface of [container, mainPage, sectionNode.type(sectionNode.props)]) {
  const marked = findNodes(surface, n => n.children?.[0] === '✎' ||
    (n.type === 'button' && String(n.children?.[0]).endsWith('presetCollapse')))
  assert.equal(marked.length, 2)
  for (const { props: { style } } of marked) {
    assert.equal(style.color, 'var(--dsw-alias-bg-base)', 'the mark and primary action must invert with the brand')
    assert.equal(style.background, 'var(--dsw-alias-brand-primary)')
  }
  assert.equal(surface.props.style.color, 'var(--dsw-alias-label-primary)')
  const styled = findNodes(surface, n => n.props?.style).map(n => n.props.style)
  for (const style of styled) {
    assert.doesNotMatch(JSON.stringify(style), /#[\da-f]{3,8}\b|rgba?\(|--dsw-alias-bg-primary\b/i)
  }
  const basic = findNodes(surface, n => n.props?.key === 'panel-basic')[0]
  assert.equal(basic.props.style.background, 'var(--dsw-alias-bg-layer-1)')
  for (const n of findNodes(surface, n => n.type === 'select' || n.props?.type === 'number')) {
    assert.equal(n.props.style.color, 'var(--dsw-alias-label-primary)')
    assert.equal(n.props.style.background, 'var(--dsw-alias-bg-layer-1)')
  }
}

const tree = JSON.stringify(container)
assert.ok(tree.includes('enabledHint'), 'the main switch must explain that written progress depends on the model')
for (const lang of ['zh', 'en']) {
  const zh = lang === 'zh'
  assert.match(messages[lang].enabledHint, zh ? /正文.*模型/ : /text.*model/i)
  assert.match(messages[lang].introPrompt, zh ? /预览.*草稿/ : /preview.*draft/i)
  assert.match(messages[lang].visibilityFolded, zh ? /展开.*已有.*不会/ : /expand.*existing.*cannot/i)
}
assert.ok(tree.includes('liveProgressHint'), 'the fallback should be discoverable in Basics')
assert.ok(tree.includes('visibilityTitle') || tree.includes('sectionDisplay'), 'page must render the display block')
assert.ok(tree.includes('tabBasic'), 'page must group the basics')
assert.ok(tree.includes('tabPrompt'), 'page must group the opening and reminder toggles')
assert.ok(tree.includes('tabAdvanced'), 'page must group the advanced fields')
assert.ok(tree.includes('maxSentencesFollow'), 'a zero sentence budget must explain that the preset decides')
assert.ok(tree.includes('visibilityNote'), 'display block must explain the settings equivalent')
assert.ok(tree.includes('sectionInterjection'), 'page must expose the local fold patch block')
assert.ok(tree.includes('introBasic'), 'every tab must open with a plain-language intro')
assert.ok(tree.includes('introInterjection'), 'the interjection tab must explain what it is for')
assert.ok(tree.includes('interjectionExample'), 'the interjection tab must include a concrete example')
assert.ok(tree.includes('interjectionEffect'), 'the interjection tab must say what the patch does not change')
assert.ok(
  tree.includes('interjectionEnable') && tree.includes('interjectionDisable'),
  'patch block must offer enable and revert actions',
)
assert.ok(tree.includes('interjectionNote'), 'patch block must explain the local-only caveat')
for (const label of ['interjectionEnable', 'interjectionDisable']) {
  const button = findNodes(container, (node) => node.type === 'button' && String(node.children?.[0]).endsWith(label))[0]
  assert.equal(button.props.disabled, true, 'patch actions must wait for a known state')
}
assert.ok(tree.includes('presetCollapse') && tree.includes('presetExpand'), 'display block must offer both presets')
assert.ok(tree.includes('enforce'), 'page must expose the enforcement toggle')
const tabButtons = findNodes(
  container,
  (node) => node.type === 'button' && (node.children ?? []).some((child) => String(child).endsWith('tabPrompt')),
)
assert.equal(tabButtons.length, 1, 'page must render a horizontal tab for each group')
assert.ok(
  findNodes(container, (node) => node.type === 'button' && (node.children ?? []).some((child) => String(child).endsWith('tabInterjection'))).length === 1,
  'the interjection block must have its own tab',
)

// --- v0.8.0: contract preset and prompt preview -----------------------------
assert.ok(tree.includes('contract'), 'page must expose the prompt contract preset')
assert.ok(tree.includes('previewTitle'), 'page must render the prompt preview block')
assert.ok(tree.includes('previewMeta'), 'preview must show a size estimate')
assert.ok(tree.includes('previewSteps'), 'preview must allow simulating silent tool steps')
assert.ok(tree.includes('previewIdle'), 'show whether the simulated reminder would trigger')
const simulation = findNodes(container, node => node.type === 'input' && node.props?.['aria-label']?.endsWith('previewSteps'))[0]
assert.equal(simulation.props.max, 14, 'the last reminder must be reachable even with the largest exemption')
assert.ok(simulation.props['aria-description']?.includes('previewThreshold'))
// Exercise the existing settings component with read-only alternate snapshots.
// Changing preview eligibility must not reset saved values or require a save.
for (const lang of ['zh', 'en']) {
  const t = key => messages[lang][key] ?? key
  const controls = overrides => {
    const value = { ...snapshot.value, ...overrides }
    const scope = { getSnapshot: () => ({ ...snapshot, value }) }
    const panel = rendered.type({ ...rendered.props, scope, t })
    return key => findNodes(panel, n => n.type === 'input' && n.props?.['aria-label'] === t(key))[0].props
  }
  for (const off of ['enabled', 'reminder', 'enforce']) {
    const input = controls({ [off]: false, escalateAfter: 4 })
    assert.equal(input('liveProgress').disabled, off === 'enabled')
    assert.equal(input('liveProgress').checked, true, 'disabling narration keeps the preference')
    assert.equal(input('enforce').disabled, off !== 'enforce')
    assert.equal(input('escalateAfter').disabled, true)
    assert.equal(input('escalateAfter').value, 4)
    assert.equal(input('escalateAfter')['aria-description'], t(off === 'enforce' ? 'needsEnforcement' : 'needsReminder'))
    assert.equal(input('previewSteps').disabled, true)
  }
  const active = controls({ announcePlan: false, minToolCalls: 10, escalateAfter: 4 })
  const wait = active('longWaitProgress')
  assert.equal(wait.checked, false)
  assert.equal(wait.disabled, false)
  assert.match(wait['aria-label'], /30/)
  assert.match(wait['aria-description'], lang === 'zh' ? /助手响应/ : /assistant/i)
  for (const off of ['enabled', 'liveProgress']) {
    const saved = controls({ [off]: false, longWaitProgress: true })('longWaitProgress')
    assert.equal(saved.disabled, true)
    assert.equal(saved.checked, true)
    assert.ok(saved['aria-description'].includes(t(off === 'enabled' ? 'progressDisabled' : 'needsProgress')))
  }
  assert.equal(controls({ reminder: false, enforce: false })('longWaitProgress').disabled, false)
  assert.match(active('enforce')['aria-description'], lang === 'zh' ? /缓存/ : /cache/i)
  assert.match(active('enforce')['aria-description'], lang === 'zh' ? /恢复汇报.*支持的接口/ : /progress resumes.*supported routes/i)
  assert.doesNotMatch(controls({ reminder: false })('enforce')['aria-description'], /缓存|cache/i)
  assert.equal(active('escalateAfter').disabled, false)
  assert.equal(active('previewSteps').disabled, false)
  assert.match(active('previewSteps')['aria-description'], /10.*11.*14/u)
  assert.match(messages[lang].previewFollow, lang === 'zh' ? /一直没有.*不会触发第三次/ : /unbroken silence.*third/i)
  for (const key of ['fixedTitle', 'fixedHint', 'fixedEnglish', 'fixedChinese', 'languageHint',
    'previewOff', 'previewNoReminder', 'previewStatic', 'previewAuto']) assert.ok(messages[lang][key], `${lang}: ${key}`)
  for (const [overrides, expected, auto] of [
    [{ enabled: false, reminder: false, enforce: false }, 'previewOff', false],
    [{ reminder: false, enforce: false }, 'previewNoReminder', true],
    [{ enforce: false }, 'previewStatic', true],
    [{ language: 'en-US', enforce: false }, 'previewStatic', false],
    [{ language: 'zh' }, 'previewIdle', false],
  ]) {
    const value = { ...snapshot.value, ...overrides }
    const panel = rendered.type({ ...rendered.props, t, scope: { getSnapshot: () => ({ ...snapshot, value }) } })
    const preview = findNodes(panel, n => n.props?.key === 'preview')[0]
    assert.equal(findNodes(preview, n => n.props?.role === 'status')[0].children[0], t(expected))
    assert.equal(findNodes(preview, n => n.children?.[0] === t('previewAuto')).length, Number(auto))
    const host = hostBuildPreview(hostResolveConfig(value))
    assert.equal(findNodes(preview, n => n.type === 'pre')[0].children[0], [host.text, host.reminder].filter(Boolean).join('\n\n'))
  }
}
// An updated page can still be connected to a plugin loaded before the
// update. Explain an absent option where it would have appeared, not on npm.
{
  const before = calls.length
  const { longWaitProgress: _wait, ...ordinary } = snapshot.value
  const { liveProgress: _live, ...neither } = ordinary
  for (const lang of ['zh', 'en']) {
    const t = key => messages[lang][key] ?? key
    const basics = (value, overrides = {}, chatMirror = null) => {
      const scope = { getSnapshot: () => ({ ...snapshot, value, ...overrides }) }
      const panel = rendered.type({ ...rendered.props, t, scope, chatMirror })
      return findNodes(panel, n => n.props?.key === 'panel-basic')[0]
    }
    const notes = block => findNodes(block, n => n.props?.key === 'progress-availability')
    for (const [value, key] of [[ordinary, 'waitNotOffered'], [{ ...ordinary, liveProgress: false }, 'waitNotOffered'],
      [neither, 'progressNotOffered']]) {
      const block = basics(value)
      const found = notes(block)
      assert.equal(found.length, 1, `${lang}: missing ${key} needs one explanation in Basics`)
      const text = JSON.stringify(found[0].children)
      assert.ok(text.includes(t(key)))
      assert.ok(text.includes(t('versionCheck')), 'the missing control must point to the version button by its label')
      assert.match(text, lang === 'zh' ? /30 秒.*刷新.*重启 DSH/ : /30.second.*refresh.*restart DSH/i)
      assert.equal(findNodes(found[0], n => ['button', 'input', 'select'].includes(n.type)).length, 0)
      for (const field of ['liveProgress', 'longWaitProgress']) {
        const count = Number(Object.hasOwn(value, field))
        assert.equal(findNodes(block, n => n.props?.['aria-label'] === t(field)).length, count)
        assert.equal(findNodes(block, n => n.props?.key === `reset-${field}`).length, count)
      }
    }
    for (const value of [snapshot.value, { ...snapshot.value, enabled: false, liveProgress: false }, {}, null,
      { ...ordinary, liveProgress: 'yes' }, { ...ordinary, longWaitProgress: null }, { ...neither, longWaitProgress: false }]) {
      assert.equal(notes(basics(value)).length, 0, 'disabled, incomplete or inconsistent data is not an upgrade signal')
    }
    for (const state of [{ status: 'loading' }, { status: 'unavailable' }, { writable: false }, { error: 'offline' }]) {
      assert.equal(notes(basics(ordinary, state)).length, 0)
    }
    assert.equal(notes(basics(ordinary, {}, mirror)).length, 0, 'disagreeing form and mirror')
  }
  assert.equal(calls.length, before, 'no writes or service calls to detect missing options')
}
assert.equal(findNodes(container, node => node.props?.['aria-pressed'] === true).length, 1)
assert.ok(findNodes(container, node => ['input', 'select'].includes(node.type)).every(node => node.props['aria-label']))
assert.ok(
  findNodes(container, (node) => node.type === 'pre').length === 1,
  'preview must render one preformatted prompt body',
)
const contractSelect = findNodes(
  container,
  (node) => node.type === 'select' && (node.children ?? []).some((child) => child?.props?.value === 'full'),
)[0]
assert.ok(contractSelect, 'contract select must render')
assert.equal(contractSelect.props.value, 'full', 'contract select must show the current value')

// The preview must equal the host's builders for every interesting config.
const matrix = [
  {},
  { style: 'concise' },
  { style: 'verbose', maxSentences: 2 },
  { contract: 'compact' },
  { contract: 'compact', language: 'en' },
  { language: 'en', announcePlan: false },
  { contract: 'compact', maxSentences: 1, announcePlan: false, minToolCalls: 2 },
  { contract: 'compact', maxSentences: 1, announcePlan: true, minToolCalls: 0 },
  { language: 'en', maxSentences: 1, minToolCalls: 0, announcePlan: false },
  { language: 'zh', maxSentences: 10, minToolCalls: 10, announcePlan: false },
  { enabled: false },
  { enabled: false, text: 'hidden', extra: 'also hidden' },
  { enforce: false },
  { escalateAfter: 3 },
  { language: 'zh', escalateAfter: 5 },
  { reminder: false },
  { reportBlockers: false, ackSteering: false },
  // Install-time overrides: the page cannot edit these, but the preview must
  // still show the body the model actually receives.
  { text: 'Only this line.' },
  { text: 'Only this line.', extra: 'And this tail.' },
  { extra: '整理成三条，不要用表格。' },
]
for (const minToolCalls of [0, 2, 5, 10]) for (const announcePlan of [true, false]) for (const escalateAfter of [1, 5]) {
  const raw = { minToolCalls, announcePlan, escalateAfter }
  const first = Math.max(escalateAfter, announcePlan ? 1 : minToolCalls + 1)
  assert.ok(first <= simulation.props.max)
  for (const silentSteps of [first - 1, first, first + 2, first + 3, first + 4]) {
    const local = moduleExports.__preview(raw, { silentSteps })
    assert.equal(local.reminder.includes('最近一轮出现过'), silentSteps >= first && silentSteps < first + 3)
    assert.equal(local.reminder.includes('进度检查：'), silentSteps >= first + 3)
    assert.deepEqual(local, hostBuildPreview(hostResolveConfig(raw), { silentSteps }))
  }
}
for (const raw of matrix) {
  for (const options of [{}, { silentSteps: 1 }, { silentSteps: 2 }, { silentSteps: 3 }, { language: 'en', silentSteps: 5 },
    { silentSteps: 1, missedOpening: false, toolCalls: 2 }, { silentSteps: 1, missedOpening: false, toolCalls: 4 },
    { silentSteps: 4, missedOpening: false, toolCalls: 6, callsBeforeLastThree: 1 },
    { silentSteps: 4, missedOpening: false, toolCalls: 6, callsBeforeLastThree: 3 }]) {
    const local = moduleExports.__preview(raw, options)
    const host = hostBuildPreview(hostResolveConfig(raw), options)
    assert.deepEqual(local, host, `preview drifted from the host for ${JSON.stringify({ raw, options })}`)
  }
}

// Changing a display select writes the Chat namespace through the settings
// service, not the plugin namespace.
function findNodes(node, predicate, found = []) {
  if (node === null || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  for (const child of node.children ?? []) findNodes(child, predicate, found)
  for (const child of Object.values(node.props ?? {})) findNodes(child, predicate, found)
  return found
}
const chatSelects = findNodes(
  container,
  (node) => node.type === 'select' && (node.children ?? []).some((child) => child?.props?.value === 'detailed'),
)
assert.equal(chatSelects.length, 1, 'expected the transcriptView select to render')
assert.equal(chatSelects[0].props.value, 'standard', 'transcriptView select must show the current value')
// Unset means "use this client's default", not "select the first option".
// Inspect the same component as the existing display tests; never write defaults.
{
  const before = calls.length
  const original = Object.getOwnPropertyDescriptor(globalThis, 'dshDesktop')
  const display = (state, desktop) => {
    if (desktop) Object.defineProperty(globalThis, 'dshDesktop', { configurable: true, value: {} })
    else delete globalThis.dshDesktop
    const panel = rendered.type({ ...rendered.props, chatScope: {
      ...chatScope, getSnapshot: () => ({ ...chatSnapshot, ...state }),
    } })
    const block = findNodes(panel, node => node.props?.key === 'visibility')[0]
    const selects = findNodes(block, node => node.type === 'select')
    const summary = findNodes(block, node => typeof node.children?.[0] === 'string' &&
      node.children[0].startsWith('interimNarration.visibilityCurrent:'))[0]?.children[0]
    return { selects, summary, foldedHint: JSON.stringify(block).includes('visibilityFolded') }
  }
  try {
    for (const desktop of [true, false]) {
      const expected = desktop ? 'standard' : 'detailed'
      for (const [saved, mode] of [[undefined, expected], [null, expected], ['normal', 'detailed'],
        ['expanded', 'detailed'], ['compact', 'compact'], ['verbose', 'verbose']]) {
        const value = Object.freeze(saved === undefined ? {} : { transcriptView: saved })
        const { selects, summary } = display({ value }, desktop)
        assert.deepEqual(selects.map(n => n.props.value), [mode, 'completion', 'all'], `display ${saved} on desktop=${desktop}`)
        const labels = selects.map(n => n.children.find(o => o.props.value === n.props.value).children[0])
        assert.equal(summary, `interimNarration.visibilityCurrent: ${labels.join(' · ')}`)
      }
      const readOnly = display({ value: {}, writable: false }, desktop)
      assert.equal(readOnly.selects[0].props.value, expected)
      assert.ok(readOnly.selects.every(n => n.props.disabled))
      const fold = { transcriptView: 'standard', collapseTiming: 'completion', foldedReplies: 'final' }
      for (const [overrides, show] of [[{}, true], [{ transcriptView: 'detailed' }, true],
        [{ transcriptView: 'compact' }, true], [{ transcriptView: 'verbose' }, false],
        [{ collapseTiming: 'next-input' }, false], [{ foldedReplies: 'all' }, false]]) {
        const value = Object.freeze({ ...fold, ...overrides })
        assert.equal(display({ value }, desktop).foldedHint, show, `fold advice: ${JSON.stringify(value)}`)
      }
      for (const status of ['loading', 'unavailable']) {
        const pending = display({ status, value: fold }, desktop)
        assert.equal(pending.foldedHint, false)
        assert.equal(pending.summary, undefined, 'an unavailable mirror has no current values')
        assert.ok(pending.selects.every(n => n.props.disabled && n.props.value === '' &&
          n.children.some(o => o.props.value === '' && o.props.disabled)))
      }
    }
    assert.equal(calls.length, before, 'displaying defaults or legacy settings must never write overrides')
    const current = display({ value: {} }, true)
    current.selects[0].props.onChange({ currentTarget: { value: 'compact' } })
    assert.deepEqual(calls.slice(before), [['chat-mutate', [{ op: 'set', path: ['transcriptView'], value: 'compact' }], 7]])
  } finally {
    if (original) Object.defineProperty(globalThis, 'dshDesktop', original)
    else delete globalThis.dshDesktop
  }
}
for (const [language, displayed] of [['en-US', 'en'], [' zh-Hans ', 'zh'], ['fr', 'auto']]) {
  const value = { ...snapshot.value, language }
  const panel = rendered.type({ ...rendered.props, scope: { getSnapshot: () => ({ ...snapshot, value }) } })
  const languageSelect = findNodes(panel, n => n.type === 'select' && n.props['aria-label'].endsWith('.language'))[0]
  assert.equal(languageSelect.props.value, displayed)
  assert.equal(value.language, language, 'rendering a locale alias must not normalize the saved value')
}
await chatSelects[0].props.onChange({ currentTarget: { value: 'verbose' } })
assert.ok(
  calls.some(([k, ops, rev]) => k === 'chat-mutate' && rev === 7 && JSON.stringify(ops) === JSON.stringify([
    { op: 'set', path: ['transcriptView'], value: 'verbose' },
  ])),
  'display control must mutate ui-chat with the live revision',
)

// ui-chat 0.2.2 added foldedReplies; the page must expose it so a folded turn
// can keep only the final answer and drop the interim narration paragraphs.
const replySelects = findNodes(
  container,
  (node) => node.type === 'select' && (node.children ?? []).some((child) => child?.props?.value === 'final'),
)
assert.equal(replySelects.length, 1, 'expected the foldedReplies select to render')
assert.equal(replySelects[0].props.value, 'all', 'foldedReplies select must show the current value')

const maxSentencesInput = findNodes(
  container,
  (node) => node.type === 'input' && node.props?.type === 'number' && node.props?.min === 0,
)[0]
assert.ok(maxSentencesInput, 'the sentence budget input must allow 0 (follow the preset)')

// The presets write all supported display fields in one save: folded by default, and a
// second button for the fully-expanded mode.
const collapseButton = findNodes(
  container,
  (node) => node.type === 'button' && String(node.children?.[0] ?? '').endsWith('presetCollapse'),
)[0]
assert.ok(collapseButton, 'collapse preset button must exist')
await collapseButton.props.onClick()
assert.ok(
  calls.some(([k, ops]) =>
    k === 'chat-mutate' &&
    JSON.stringify(ops) === JSON.stringify([
      { op: 'set', path: ['transcriptView'], value: 'standard' },
      { op: 'set', path: ['collapseTiming'], value: 'completion' },
      { op: 'set', path: ['foldedReplies'], value: 'final' },
    ]),
  ),
  'collapse preset must set standard + completion + final-only replies',
)

const expandButton = findNodes(
  container,
  (node) => node.type === 'button' && String(node.children?.[0] ?? '').endsWith('presetExpand'),
)[0]
assert.ok(expandButton, 'expand preset button must exist')
await expandButton.props.onClick()
assert.ok(
  calls.some(([k, ops]) =>
    k === 'chat-mutate' &&
    JSON.stringify(ops) === JSON.stringify([
      { op: 'set', path: ['transcriptView'], value: 'detailed' },
      { op: 'set', path: ['collapseTiming'], value: 'next-input' },
      { op: 'set', path: ['foldedReplies'], value: 'all' },
    ]),
  ),
  'expand preset must set detailed + next-input + all replies',
)

// The plugin's own fields are still saved through its own namespace.
const saveButton = findNodes(
  container,
  (node) => node.type === 'button' && String(node.children?.[0] ?? '').endsWith('save'),
)[0]
assert.ok(saveButton, 'save button must exist')

// --- version row (1.0.2+): installed version and an on-demand npm check -----
assert.ok(tree.includes('versionCurrent'), 'page must show the installed version')
assert.ok(tree.includes('versionHint'), 'page must explain that the profile copy can drift')
const versionButton = findNodes(
  container,
  (node) => node.type === 'button' && String(node.children?.[0] ?? '').endsWith('versionCheck'),
)[0]
assert.ok(versionButton, 'page must offer an npm update check')
const versionBox = findNodes(container, node => node.props?.key === 'version')[0]
assert.equal(versionBox.props.style.overflowWrap, 'anywhere')
const versionStatus = findNodes(versionBox, node => node.props?.role === 'status')
assert.equal(versionStatus.length, 1, 'the live region must exist before the first check')
assert.equal(versionStatus[0].props['aria-atomic'], true)
assert.equal(versionStatus[0].children[0], '')

// --- `/narration` command ---------------------------------------------------
const command = commandRegistrations[0]
assert.ok(command, 'apply must register the /narration command')
assert.equal(command.name, 'narration')
assert.equal(typeof command.label, 'function')
assert.equal(typeof command.description, 'function')
assert.equal(command.available({}), true)
assert.equal(command.ui.kind, 'popupSelect')
assert.equal(command.ui.searchMode, undefined, 'searchMode is removed from popupSelect in newer DSH')
const commandLabels = command.ui.searchLabels()
assert.equal(typeof commandLabels.placeholder, 'string')
const commandRows = await command.ui.options()
assert.ok(commandRows.some((row) => row.id === 'style:standard' && row.active === true), 'active style row must be marked')
const pause = commandRows.find(row => row.group?.name === 'switch')
assert.equal(pause.label, 'interimNarration.commandTurnOff')
assert.ok(commandRows.some((row) => row.id === 'display-visible'))
assert.ok(commandRows.some((row) => row.id === 'display-default'))

const beforeBadStyle = calls.length
await assert.rejects(command.ui.onSelect({ id: 'style:detailed' }), /writeRejected/)
assert.equal(calls.length, beforeBadStyle, 'never submit a stale or invalid style to the host')
await command.ui.onSelect({ id: 'style:verbose' })
assert.ok(
  calls.some(([k, ops, rev]) => k === 'mutate' && rev === 3 && JSON.stringify(ops) === JSON.stringify([
    { op: 'set', path: ['style'], value: 'verbose' },
  ])),
  '/narration style pick must write the narration namespace',
)
await command.ui.onSelect(pause)
assert.ok(
  calls.some(([k, ops]) => k === 'mutate' && JSON.stringify(ops) === JSON.stringify([
    { op: 'set', path: ['enabled'], value: false },
  ])),
  '/narration pause must turn narration off',
)
// An already-open menu must still mean what the user saw, even when a second
// window applied that action in the meantime. Avoid creating redundant overrides.
snapshot.value.enabled = false
const resume = (await command.ui.options()).find(row => row.group?.name === 'switch')
assert.equal(resume.label, 'interimNarration.commandTurnOn')
const beforeStalePause = calls.length
await command.ui.onSelect(pause)
assert.equal(calls.length, beforeStalePause, 'stale Pause must not turn narration back on')
await command.ui.onSelect(resume)
assert.deepEqual(calls.at(-1), ['mutate', [{ op: 'set', path: ['enabled'], value: true }], 3])
snapshot.value.enabled = true
const beforeStaleResume = calls.length
await command.ui.onSelect(resume)
assert.equal(calls.length, beforeStaleResume, 'stale Resume must not pause narration')
await command.ui.onSelect({ id: 'display-visible' })
assert.ok(
  calls.some(([k, ops]) => k === 'chat-mutate' && JSON.stringify(ops) === JSON.stringify([
    { op: 'set', path: ['transcriptView'], value: 'detailed' },
    { op: 'set', path: ['collapseTiming'], value: 'next-input' },
    { op: 'set', path: ['foldedReplies'], value: 'all' },
  ])),
  '/narration display preset must write ui-chat',
)

// Reject false results on both controller APIs without repeating failed writes.
const originalMutate = scope.mutate
const originalChatMutate = chatScope.mutate
let attempts = 0
const reject = async () => { attempts++; return false }
scope.mutate = chatScope.mutate = reject
await assert.rejects(command.ui.onSelect({ id: 'style:verbose' }), /interimNarration\.writeRejected/)
scope.set = reject
await assert.rejects(command.ui.onSelect(pause), /interimNarration\.writeRejected/)
await assert.rejects(command.ui.onSelect({ id: 'display-visible' }), /interimNarration\.writeRejected/)
await collapseButton.props.onClick()
assert.equal(attempts, 4, 'each rejected action must attempt the write once')
snapshot.status = chatSnapshot.status = 'loading'
await assert.rejects(command.ui.onSelect(pause), /writeRejected/)
await assert.rejects(command.ui.onSelect({ id: 'display-default' }), /commandDisplayUnavailable/)
await expandButton.props.onClick()
assert.equal(attempts, 4, 'loading snapshots must not be written')
snapshot.status = chatSnapshot.status = 'ready'
delete scope.set
scope.mutate = originalMutate
chatScope.mutate = originalChatMutate

// The composer commits only the changed fields, once, against the live
// revision. Locale aliases and every unrelated preference remain untouched.
{
  const before = { ...snapshot }
  const writes = []
  const choices = async () => (await command.ui.options()).filter(row => row.group.name === 'fixed')
  const set = (key, value) => ({ op: 'set', path: [key], value })
  const [chinese, english] = await choices()
  assert.deepEqual([chinese.id, english.id], ['fixed:zh', 'fixed:en'])
  assert.deepEqual([chinese.detail, english.detail], ['fixed:zh', 'fixed:en'], 'popup search uses label and detail, not id')
  assert.ok(!chinese.active && !english.active)
  try {
    scope.mutate = async (ops, revision) => { writes.push({ ops, revision }); return true }
    snapshot.revision = 4
    await command.ui.onSelect(english)
    assert.deepEqual(writes.splice(0), [{ revision: 4, ops: [set('language', 'en'), set('enforce', false)] }])
    snapshot.value = { ...snapshot.value, language: 'en-US', reminder: false, enabled: false }
    await command.ui.onSelect(english)
    assert.deepEqual(writes.splice(0), [{ revision: 4, ops: [set('enforce', false)] }])
    snapshot.value.enforce = false
    assert.equal((await choices())[1].active, true)
    await command.ui.onSelect(english)
    assert.equal(writes.length, 0)
    await command.ui.onSelect(chinese)
    assert.deepEqual(writes.splice(0), [{ revision: 4, ops: [set('language', 'zh')] }])
    await assert.rejects(command.ui.onSelect({ id: 'fixed:auto' }), /writeRejected/)
    snapshot.writable = false
    assert.deepEqual(await choices(), [])
    await assert.rejects(command.ui.onSelect(chinese), /writeRejected/)
    snapshot.writable = true
    snapshot.status = 'loading'
    assert.deepEqual(await choices(), [])
    await assert.rejects(command.ui.onSelect(chinese), /writeRejected/)
    assert.equal(writes.length, 0)
    snapshot.status = 'ready'
    scope.mutate = async () => { writes.push('rejected'); return false }
    await assert.rejects(command.ui.onSelect(chinese), /writeRejected/)
    assert.deepEqual(writes, ['rejected'])
  } finally {
    Object.assign(snapshot, before)
    scope.mutate = originalMutate
  }
}

// Re-render the actual page after each interaction. The buttons edit a draft,
// unlike a slash-command pick. Don't use the draft helpers to predict writes.
{
  const hooks = { useState: react.useState, useEffect: react.useEffect, useRef: react.useRef }
  const states = [], writes = [], cleanups = []
  let index, refresh, finish, fail
  let current = { ...snapshot, value: { ...snapshot.value, language: ' zh-Hans ' } }
  // This describes both namespaces, just as configForms.describe() does.
  // Initially omit ensure() to exercise hosts without a refresh API.
  let refreshError = null, mirrorOverride = null
  let settingsMirror
  const shared = {
    ...mirror,
    getSnapshot: () => ({ ...mirrorState, error: refreshError, view: {
      writable: current.writable,
      namespaces: [chatView, { ns: PLUGIN, revision: current.revision, value: current.value, user: current.user, ...mirrorOverride }],
    } }),
  }
  settingsMirror = shared
  const model = {
    getSnapshot: () => current,
    subscribe(listener) { refresh = listener; return () => { refresh = null } },
    mutate(ops, revision) {
      writes.push({ ops, revision })
      return new Promise((resolve, reject) => { finish = resolve; fail = reject })
    },
  }
  const render = () => {
    index = 0
    const panel = rendered.type({ ...rendered.props, scope: model, chatMirror: settingsMirror })
    const button = key => findNodes(panel, n => n.type === 'button' && n.children?.[0] === `interimNarration.${key}`)[0].props
    const field = key => findNodes(panel, n => ['input', 'select'].includes(n.type) && n.props['aria-label'] === `interimNarration.${key}`)[0].props
    const reset = key => findNodes(panel, n => n.props?.key === `reset-${key}`)[0].props
    const notices = findNodes(panel, n => n.props?.role === 'alert' || n.props?.role === 'status').map(n => n.children[0])
    return { button, field, reset, notices, text: JSON.stringify(panel) }
  }
  try {
    react.useState = init => {
      const i = index++
      if (!(i in states)) states[i] = hooks.useState(init)[0]
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v }]
    }
    react.useRef = init => react.useState(() => ({ current: init }))[0]
    react.useEffect = effect => {
      const i = index++
      if (i in states) return
      states[i] = true
      const off = effect()
      if (typeof off === 'function') cleanups.push(off)
    }
    render().field('language').onChange({ currentTarget: { value: 'en' } })
    assert.equal(render().button('save').disabled, false)
    render().field('language').onChange({ currentTarget: { value: 'zh' } })
    assert.equal(render().button('save').disabled, true, 'selecting the original language preserves the saved region tag')
    // The draft can change while a check is in flight, or after it finishes.
    const realFetch = globalThis.fetch
    try {
      for (const [details, diagnosis, next] of [
        [{ version: '0.0.1' }, 'versionMismatch', 'versionRefresh'],
        [{ fileVersion: '9.0.0' }, 'versionFilesNewer', 'versionRestart'],
        [{ fileVersion: '0.0.1' }, 'versionFilesDiffer', 'versionReviewSource'],
      ]) {
        globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, version: moduleExports.__version, ...details }) })
        const check = render().button('versionCheck').onClick()
        render().field('style').onChange({ currentTarget: { value: 'verbose' } })
        await check
        const note = () => render().notices.find(text => text?.includes(diagnosis))
        assert.ok(note()?.includes('progressReviewDraft') && !note().includes(next), diagnosis)
        assert.equal(render().field('style').value, 'verbose')
        render().button('discard').onClick()
        assert.ok(note()?.includes(next) && !note().includes('progressReviewDraft'), diagnosis)
        assert.equal(writes.length, 0)
      }
    } finally { globalThis.fetch = realFetch }
    render().field('style').onChange({ currentTarget: { value: 'concise' } })
    render().button('fixedEnglish').onClick()
    const en = render()
    assert.equal(en.field('language').value, 'en')
    assert.equal(en.field('enforce').checked, false)
    assert.equal(en.field('previewSteps').disabled, true)
    assert.equal(en.button('fixedEnglish')['aria-pressed'], true)
    assert.match(en.text, /previewStatic/)
    assert.match(en.text, /## Narration reminder/)
    assert.doesNotMatch(en.text, /previewAuto/)
    en.button('fixedChinese').onClick()
    assert.equal(render().field('style').value, 'concise')
    assert.equal(writes.length, 0)
    const pending = render().button('save').onClick()
    assert.equal(render().button('fixedEnglish').disabled, true)
    assert.deepEqual(writes, [{ revision: 3, ops: [
      { op: 'set', path: ['style'], value: 'concise' }, { op: 'set', path: ['enforce'], value: false },
    ] }], 'returning to the stored locale must not replace its region tag')
    finish(false)
    await pending
    assert.equal(render().field('enforce').checked, false, 'a rejected save keeps the draft')
    current = { ...current, revision: 4 }
    refresh()
    assert.equal(render().button('fixedEnglish').disabled, true, 'review conflicts first')
    assert.equal(render().button('save').disabled, true)
    render().button('discard').onClick()
    assert.equal(render().field('enforce').checked, true)
    assert.equal(render().field('style').value, 'standard')
    current = { ...current, writable: false }
    refresh()
    assert.equal(render().button('fixedEnglish').disabled, true)
    assert.equal(writes.length, 1)

    // A second event can reach the original handlers before React re-renders.
    current = { ...current, writable: true, user: { style: 'standard' } }
    refresh()
    render().field('style').onChange({ currentTarget: { value: 'verbose' } })
    const frame = render()
    const save = frame.button('save').onClick()
    const duplicate = frame.button('save').onClick()
    const competingReset = frame.reset('style').onClick()
    assert.equal(writes.length, 2, 'overlapping saves and resets must not queue another write')
    // A superseded host write can resolve true without updating the mirror.
    finish(true)
    await Promise.all([save, duplicate, competingReset])
    assert.equal(render().field('style').value, 'verbose', 'unconfirmed save must keep the draft')
    assert.ok(render().notices.includes('interimNarration.narrationUnconfirmed'))
    assert.ok(!render().notices.includes('interimNarration.saved'))
    const dropped = render().button('save').onClick()
    fail(new Error('PRIVATE_TRANSPORT_DETAILS'))
    await dropped
    assert.doesNotMatch(render().text, /PRIVATE_TRANSPORT_DETAILS/)
    assert.ok(render().notices.includes('interimNarration.narrationUnconfirmed'))
    assert.equal(render().field('style').value, 'verbose')
    const refused = render().button('save').onClick()
    finish(false)
    await refused
    assert.ok(render().notices.includes('interimNarration.writeRejected'))
    assert.equal(render().field('style').value, 'verbose')
    // Equal to the default is not enough: the override must actually be gone.
    const unclearReset = render().reset('style').onClick()
    finish(true)
    await unclearReset
    assert.ok(render().notices.includes('interimNarration.narrationUnconfirmed'))
    assert.equal(render().field('style').value, 'verbose')
    render().field('debug').onChange({ currentTarget: { checked: true } })
    const confirmedReset = render().reset('style').onClick()
    current = { ...current, revision: 5, user: {} }
    refresh()
    finish(true)
    await confirmedReset
    assert.ok(render().notices.includes('interimNarration.resetDone'))
    assert.equal(render().field('style').value, 'standard')
    assert.equal(render().field('debug').checked, true)
    const confirmed = render().button('save').onClick()
    assert.deepEqual(writes.at(-1), { revision: 5, ops: [{ op: 'set', path: ['debug'], value: true }] })
    current = { ...current, revision: 6, user: { debug: true }, value: { ...current.value, debug: true } }
    refresh()
    finish(true)
    await confirmed
    assert.ok(render().notices.includes('interimNarration.saved'))
    assert.equal(render().button('save').disabled, true)
    const stale = render()
    current = { ...current, revision: 7, user: {}, value: { ...current.value, debug: false } }
    refresh()
    assert.ok(!render().notices.includes('interimNarration.saved'), 'a newer revision must retire the old success')
    const count = writes.length
    const late = stale.button('resetAll').onClick()
    assert.equal(writes.length, count, 'a stale page must not submit a reset')
    await late
    assert.ok(render().notices.includes('interimNarration.narrationChanged'))

    // Reset first, then Save in the same frame. A competing window has
    // changed another edited field by the time the reset is acknowledged.
    render().field('style').onChange({ currentTarget: { value: 'verbose' } })
    render().field('debug').onChange({ currentTarget: { checked: true } })
    const resetFrame = render()
    const resetting = resetFrame.reset('debug').onClick()
    const blockedSave = resetFrame.button('save').onClick()
    assert.equal(writes.length, count + 1)
    current = { ...current, revision: 9, user: { style: 'concise' }, value: { ...current.value, style: 'concise' } }
    refresh()
    finish(true)
    await Promise.all([resetting, blockedSave])
    assert.equal(render().field('debug').checked, false)
    assert.equal(render().field('style').value, 'verbose')
    assert.match(render().text, /changedElsewhere/)
    assert.equal(render().button('save').disabled, true, 'a reset must not silently rebase a conflicting draft')
    render().button('keepEdits').onClick()

    // An older write can settle without a mirror update. One fresh read
    // should confirm the actual values, without replaying the write.
    const reads = []
    shared.ensure = async options => {
      reads.push(options)
      current = { ...current, revision: 10, user: { style: 'verbose' }, value: { ...current.value, style: 'verbose' } }
      refresh()
    }
    const delayed = render().button('save').onClick()
    assert.deepEqual(writes.at(-1), { revision: 9, ops: [{ op: 'set', path: ['style'], value: 'verbose' }] })
    finish(true)
    await delayed
    assert.deepEqual(reads, [{ refresh: true }])
    assert.equal(writes.length, count + 2)
    assert.ok(render().notices.includes('interimNarration.saved'))
    assert.equal(render().button('save').disabled, true)

    // A failed revalidation retains ready data. Even a matching value must
    // not be reported as saved if the refresh itself failed.
    render().field('style').onChange({ currentTarget: { value: 'standard' } })
    shared.ensure = async options => {
      reads.push(options)
      refreshError = 'PRIVATE_REFRESH_DETAILS'
      current = { ...current, revision: 11, user: {}, value: { ...current.value, style: 'standard' } }
      refresh()
    }
    const uncertain = render().button('save').onClick()
    finish(true)
    await uncertain
    assert.equal(reads.length, 2)
    assert.equal(writes.length, count + 3)
    assert.ok(render().notices.includes('interimNarration.narrationUnconfirmed'))
    assert.ok(!render().notices.includes('interimNarration.saved'))
    assert.doesNotMatch(render().text, /PRIVATE_REFRESH_DETAILS/)
    assert.equal(render().button('discard').disabled, false, 'the unconfirmed edit is retained')

    // The controller can retain a previous decoded value when the incoming
    // view is malformed. A ready form alone cannot vouch for that view.
    refreshError = null
    render().button('discard').onClick()
    for (const mismatch of ['missing', 'revision', 'value', 'override']) {
      render().field('debug').onChange({ currentTarget: { checked: true } })
      const priorReads = reads.length, priorWrites = writes.length
      shared.ensure = async options => { reads.push(options) }
      const resetting = render().reset('debug').onClick()
      current = { ...current, revision: current.revision + 1 }
      mirrorOverride = {
        missing: { ns: 'another-plugin' },
        revision: { revision: current.revision - 1 },
        value: { value: { ...current.value, debug: true } },
        override: { user: { debug: false } },
      }[mismatch]
      refresh()
      finish(true)
      await resetting
      assert.ok(render().notices.includes('interimNarration.narrationUnconfirmed'), mismatch)
      assert.equal(render().field('debug').checked, true, 'do not drop an unverified reset target')
      assert.equal(reads.length, priorReads + 1)
      assert.equal(writes.length, priorWrites + 1)
      mirrorOverride = null
      render().button('discard').onClick()
    }
    // A competing override may leave the effective value unchanged. The
    // local draft must not acquire permission to overwrite it implicitly.
    render().field('style').onChange({ currentTarget: { value: 'verbose' } })
    const resetOther = render().reset('debug').onClick()
    current = { ...current, revision: current.revision + 1, user: { style: current.value.style } }
    refresh()
    finish(true)
    await resetOther
    assert.equal(render().field('style').value, 'verbose')
    assert.match(render().text, /changedElsewhere/)
    assert.equal(render().button('save').disabled, true)

    // A reconnected host can reuse a revision. The current form and describe
    // mirror agree, but the draft was created against a different value.
    render().button('discard').onClick()
    render().field('style').onChange({ currentTarget: { value: 'verbose' } })
    const beforeReconnect = writes.length
    const oldFrame = render()
    current = { ...current, value: { ...current.value, style: 'concise' }, user: { style: 'concise' } }
    refresh()
    assert.match(render().text, /changedElsewhere/, 'revision reuse must not hide an edited field change')
    assert.equal(render().button('save').disabled, true)
    await oldFrame.button('save').onClick()
    assert.equal(writes.length, beforeReconnect)
    render().button('keepEdits').onClick()
    assert.equal(render().button('save').disabled, false)
    assert.equal(render().field('style').value, 'verbose')

    // A stale shared document should recover by reading only. It must not
    // submit the action that was clicked against an unverified view.
    refreshError = 'PRIVATE_STALE_DOCUMENT'
    const beforeRecovery = reads.length
    shared.ensure = async options => { reads.push(options); refreshError = null; refresh() }
    await render().button('save').onClick()
    assert.equal(writes.length, beforeReconnect)
    assert.equal(reads.length, beforeRecovery + 1)
    assert.ok(render().notices.includes('interimNarration.narrationChanged'))
    assert.equal(render().field('style').value, 'verbose')

    // Older clients expose only the form. Confirm from its resolved values;
    // never require an optional describe service to save a valid edit.
    settingsMirror = null
    const finalSave = render().button('save').onClick()
    assert.equal(writes.length, beforeReconnect + 1)
    current = { ...current, revision: current.revision + 1, value: { ...current.value, style: 'verbose' }, user: { style: 'verbose' } }
    refresh()
    finish(true)
    await finalSave
    assert.ok(render().notices.includes('interimNarration.saved'))
    current = { ...current, value: { ...current.value, style: 'standard' }, user: {} }
    refresh()
    assert.ok(!render().notices.includes('interimNarration.saved'), 'a reused revision cannot keep stale success feedback')

    // The dependent switch is a draft until Save. It retains its preference
    // when the parent is disabled and never rewrites unrelated fields.
    const beforeWait = writes.length
    render().field('longWaitProgress').onChange({ currentTarget: { checked: true } })
    render().field('liveProgress').onChange({ currentTarget: { checked: false } })
    assert.equal(render().field('longWaitProgress').checked, true)
    assert.equal(render().reset('longWaitProgress').disabled, true)
    render().field('liveProgress').onChange({ currentTarget: { checked: true } })
    assert.equal(writes.length, beforeWait)
    const waiting = render().button('save').onClick()
    assert.deepEqual(writes.at(-1), { revision: current.revision, ops: [{ op: 'set', path: ['longWaitProgress'], value: true }] })
    current = { ...current, revision: current.revision + 1, user: { longWaitProgress: true },
      value: { ...current.value, longWaitProgress: true } }
    refresh()
    finish(true)
    await waiting
    assert.ok(render().notices.includes('interimNarration.saved'))

    // An older Host can reconnect while a reset is in flight. Absence of the
    // field isn't confirmation. Never send an unknown path, even for unset.
    const live = current
    const { longWaitProgress, ...legacy } = live.value
    const clearing = render().reset('longWaitProgress').onClick()
    assert.deepEqual(writes.at(-1).ops, [{ op: 'unset', path: ['longWaitProgress'] }])
    current = { ...live, value: legacy, user: {} }
    refresh()
    finish(true)
    await clearing
    assert.ok(render().notices.includes('interimNarration.narrationUnconfirmed'))
    assert.match(render().text, /waitNotOffered/)
    settingsMirror = shared
    assert.match(render().text, /waitNotOffered/)
    refreshError = 'STALE_DOCUMENT'
    assert.doesNotMatch(render().text, /waitNotOffered/)
    refreshError = null
    mirrorOverride = { revision: current.revision + 1 }
    assert.doesNotMatch(render().text, /waitNotOffered/)
    mirrorOverride = null
    assert.match(render().text, /waitNotOffered/)
    for (const action of ['resetAll', 'resetPage']) {
      const resetting = render().button(action).onClick()
      const keys = writes.at(-1).ops.map(op => op.path[0])
      assert.ok(keys.includes('liveProgress') && !keys.includes('longWaitProgress'))
      finish(true)
      await resetting
    }
    current = live
    refresh()
    assert.doesNotMatch(render().text, /waitNotOffered|progressNotOffered/)
    render().field('longWaitProgress').onChange({ currentTarget: { checked: false } })
    render().field('style').onChange({ currentTarget: { value: 'concise' } })
    const pendingFrame = render()
    current = { ...live, value: legacy, user: {} }
    refresh()
    const countBeforeReconnect = writes.length
    await pendingFrame.button('save').onClick()
    assert.equal(writes.length, countBeforeReconnect)
    assert.equal(render().button('save').disabled, true)
    assert.match(render().text, /progressReviewDraft/)
    render().button('keepSupportedEdits').onClick()
    const compatible = render().button('save').onClick()
    assert.deepEqual(writes.at(-1).ops, [{ op: 'set', path: ['style'], value: 'concise' }])
    finish(false)
    await compatible
  } finally {
    for (const cleanup of cleanups) cleanup()
    Object.assign(react, hooks)
  }
}

// --- reset controls --------------------------------------------------------
const { editDraft, reconcileDraft, draftOps } = moduleExports.__draft
const nextSnapshot = { ...snapshot, revision: 4, value: { ...snapshot.value, language: 'en' } }
const firstEdit = editDraft(null, snapshot, 'style', 'verbose')
const secondEdit = editDraft(firstEdit, nextSnapshot, 'debug', true)
assert.equal(secondEdit.revision, 3, 'external changes must not silently advance a draft revision')
assert.deepEqual(draftOps(secondEdit), [
  { op: 'set', path: ['style'], value: 'verbose' },
  { op: 'set', path: ['debug'], value: true },
], 'an untouched language setting must never be overwritten')
const reviewed = reconcileDraft(secondEdit, nextSnapshot)
assert.equal(reviewed.revision, 4)
assert.deepEqual(reviewed.fields, { style: 'verbose', debug: true })
const afterReset = reconcileDraft(reviewed, { ...nextSnapshot, revision: 5 }, ['debug'])
assert.equal(afterReset.revision, 5)
assert.equal(afterReset.base.revision, 5)
assert.deepEqual(afterReset.fields, { style: 'verbose' }, 'reset keeps unrelated edits')
assert.equal(reconcileDraft(afterReset, nextSnapshot, ['style']), null)
assert.equal(editDraft(firstEdit, snapshot, 'style', 'standard'), null, 'reverting a change removes the draft')
assert.deepEqual(draftOps(editDraft(null, snapshot, 'maxSentences', undefined)), [{ op: 'unset', path: ['maxSentences'] }])
const resetButtons = findNodes(
  container,
  (node) => node.type === 'button' && String(node.props?.title ?? '').endsWith('resetField'),
)
const fields = Object.keys(snapshot.value).sort()
assert.equal(resetButtons.length, fields.length, 'every editable field must offer one reset button')
assert.equal(new Set(resetButtons.map(node => node.props['aria-label'])).size, fields.length)
assert.deepEqual(draftOps(editDraft(null, snapshot, 'liveProgress', false)), [
  { op: 'set', path: ['liveProgress'], value: false },
])
await resetButtons[0].props.onClick()
assert.ok(
  calls.some(([k, ops]) => k === 'mutate' && JSON.stringify(ops) === JSON.stringify([
    { op: 'unset', path: ['enabled'] },
  ])),
  'reset must send an unset op for that field',
)
const resetAllButton = findNodes(
  container,
  (node) => node.type === 'button' && String(node.children?.[0] ?? '').endsWith('resetAll'),
)[0]
assert.ok(resetAllButton, 'reset-all button must exist')
await resetAllButton.props.onClick()
assert.ok(
  calls.some(([k, ops]) => k === 'mutate' && Array.isArray(ops) && ops.every(op => op.op === 'unset') &&
    JSON.stringify(ops.map(op => op.path.join('.')).sort()) === JSON.stringify(fields)),
  'reset-all must unset all editable fields at once',
)
const subagentSelects = findNodes(
  container,
  (node) => node.type === 'select' && (node.children ?? []).some((child) => child?.props?.value === 'skip'),
)
assert.ok(subagentSelects.length >= 1, 'the subagent setting must render as a select')
assert.equal(subagentSelects[0].props.value, 'inherit', 'subagents default to inherit')

const pageResetButtons = findNodes(
  container,
  (node) => node.type === 'button' && /\.(resetPage|resetDisplay)$/.test(node.children?.[0]),
)
assert.ok(pageResetButtons.length >= 4, 'each tab page must offer its own reset button')
await pageResetButtons[0].props.onClick()
assert.ok(
  calls.some(([k, ops]) => k === 'mutate' && JSON.stringify(ops) === JSON.stringify([
    { op: 'unset', path: ['enabled'] },
    { op: 'unset', path: ['liveProgress'] },
    { op: 'unset', path: ['longWaitProgress'] },
    { op: 'unset', path: ['style'] },
    { op: 'unset', path: ['contract'] },
    { op: 'unset', path: ['maxSentences'] },
    { op: 'unset', path: ['minToolCalls'] },
    { op: 'unset', path: ['language'] },
  ])),
  'page reset must unset only that page fields',
)
await pageResetButtons[2].props.onClick()
assert.ok(
  calls.some(([k, ops]) => k === 'chat-mutate' && JSON.stringify(ops) === JSON.stringify([
    { op: 'unset', path: ['transcriptView'] },
    { op: 'unset', path: ['collapseTiming'] },
    { op: 'unset', path: ['foldedReplies'] },
  ])),
  'display reset must restore inheritance without assuming desktop and browser defaults are the same',
)

// On 0.2.1 a single unknown path causes rejection of the whole write, even
// when the operation is unset. Both entry points must use the same contract.
{
  const original = { ...chatSnapshot }
  const writes = []
  const settings = () => {
    const panel = rendered.type(rendered.props)
    const display = findNodes(panel, node => node.props?.key === 'panel-display')[0]
    const button = key => findNodes(display, n => n.type === 'button' && n.children?.[0] === `interimNarration.${key}`)[0]
    return { text: JSON.stringify(display), selects: findNodes(display, n => n.type === 'select'), button }
  }
  const displayMenu = async () => (await command.ui.options()).filter(row => row.group.name === 'display')
  const [modernPick] = await displayMenu()
  const expectedKeys = ['transcriptView', 'collapseTiming']
  try {
    chatScope.mutate = async (ops, revision) => {
      writes.push({ ops, revision })
      return ops.every(op => expectedKeys.includes(op.path[0]))
    }
    chatView.schema = chatSchema(false)
    chatSnapshot.value = { collapseTiming: 'completion', transcriptView: 'standard' }
    const old = settings()
    assert.deepEqual(old.selects.map(n => n.props.value), ['standard', 'completion'])
    assert.match(old.text, /visibilityStepsOnly/)
    assert.doesNotMatch(old.text, /foldedReplies|repliesAll|repliesFinal|presetCollapseHint|presetExpandHint|visibilityFolded/)
    const menu = await displayMenu()
    assert.deepEqual(menu.map(n => n.label), ['interimNarration.commandDisplaySteps', 'interimNarration.commandDisplayVisible'])
    assert.equal(menu[0].active, true)
    assert.equal(writes.length, 0, 'inspection must not probe support with a write')
    await assert.rejects(command.ui.onSelect(modernPick), /commandDisplayUnavailable/)
    await collapseButton.props.onClick()
    await pageResetButtons[2].props.onClick()
    assert.equal(writes.length, 0, 'a previously open page or menu must not apply a different preset after reconnect')
    for (const [index, key, values] of [
      [0, 'presetCollapse', ['standard', 'completion']], [1, 'presetExpand', ['detailed', 'next-input']],
    ]) {
      await old.button(key).props.onClick()
      await command.ui.onSelect(menu[index])
      const expected = { ops: expectedKeys.map((field, i) => ({ op: 'set', path: [field], value: values[i] })), revision: 7 }
      assert.deepEqual(writes.splice(0), [expected, expected], 'each pick is a single atomic two-field write')
    }
    await old.button('resetDisplay').props.onClick()
    assert.deepEqual(writes.splice(0), [{ ops: expectedKeys.map(key => ({ op: 'unset', path: [key] })), revision: 7 }])
    await old.selects[0].props.onChange({ currentTarget: { value: 'compact' } })
    assert.deepEqual(writes.splice(0), [{ ops: [{ op: 'set', path: ['transcriptView'], value: 'compact' }], revision: 7 }])
    chatView.schema = chatSchema(true)
    chatSnapshot.value = {}
    assert.equal(settings().selects[2].props.value, 'all', 'not overriding a supported field does not make it unsupported')
    assert.equal((await displayMenu())[0].label, 'interimNarration.commandDisplayDefault')
    await assert.rejects(command.ui.onSelect(menu[1]), /commandDisplayUnavailable/)
    await old.button('resetDisplay').props.onClick()
    assert.equal(writes.length, 0, 'never expand an old two-field action into a three-field write')
    for (const state of ['stale', 'revision', 'invalid', 'dangling', 'read-only']) {
      mirrorState.error = state === 'stale' ? 'private refresh failure' : null
      chatView.revision = state === 'revision' ? 8 : 7
      chatView.schema = state === 'invalid' ? { uid: 0, refs: {} } : chatSchema(true)
      if (state === 'dangling') chatView.schema.refs[0] = null
      mirrorState.view.writable = state !== 'read-only'
      const blocked = settings()
      assert.ok(blocked.selects.every(node => node.props.disabled), state)
      assert.ok(blocked.button('resetDisplay').props.disabled, state)
      assert.doesNotMatch(blocked.text, /visibilityStepsOnly|private refresh failure/)
      assert.deepEqual(await displayMenu(), [], state)
      await assert.rejects(command.ui.onSelect(modernPick), /commandDisplayUnavailable/)
      await expandButton.props.onClick()
      assert.equal(writes.length, 0, state)
    }
    for (const lang of ['zh', 'en']) {
      for (const key of ['visibilityStepsOnly', 'visibilityUnverified', 'commandDisplaySteps', 'resetDisplay', 'visibilityUnconfirmed']) {
        assert.ok(messages[lang][key], `${lang}: ${key}`)
      }
    }
  } finally {
    mirrorState.error = null
    mirrorState.view.writable = true
    chatView.schema = chatSchema(true)
    chatView.revision = 7
    Object.assign(chatSnapshot, original)
    chatScope.mutate = originalChatMutate
  }
}

// Observe a schema-only reconnect through the actual settings effect. A
// second click while a save is pending cannot enqueue a reset or a retry.
{
  const hooks = { useState: react.useState, useEffect: react.useEffect }
  const values = [], cleanups = []
  let finish, attempts = 0
  try {
    react.useEffect = run => {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
    }
    react.useState = init => [hooks.useState(init)[0], value => values.push(value)]
    const panel = rendered.type(rendered.props)
    const button = key => findNodes(panel, n => n.type === 'button' && n.children?.[0] === `interimNarration.${key}`)[0]
    assert.equal(mirrorListeners.size, 1)
    chatScope.mutate = () => new Promise(resolve => { attempts++; finish = resolve })
    const first = button('presetCollapse').props.onClick()
    const other = button('resetDisplay').props.onClick()
    assert.equal(attempts, 1)
    chatView.schema = chatSchema(false)
    for (const sync of mirrorListeners) sync()
    assert.deepEqual(values.at(-1).fields, ['transcriptView', 'collapseTiming'])
    finish(true)
    await Promise.all([first, other])
    assert.deepEqual(values.at(-1), { kind: 'error', message: 'visibilityUnconfirmed' })
    chatView.schema = chatSchema(true)
    for (const sync of mirrorListeners) sync()
    assert.equal(values.at(-1).fields.length, 3)
    chatScope.mutate = async () => { throw new Error('PRIVATE_TRANSPORT_DETAILS') }
    await button('presetExpand').props.onClick()
    assert.deepEqual(values.at(-1), { kind: 'error', message: 'visibilityUnconfirmed' })
    chatScope.mutate = async () => false
    await button('presetExpand').props.onClick()
    assert.deepEqual(values.at(-1), { kind: 'error', message: 'writeRejected' })
    chatScope.mutate = async () => true
    await button('presetCollapse').props.onClick()
    assert.deepEqual(values.at(-1), { kind: 'error', message: 'visibilityUnconfirmed' }, 'a superseded save must not claim success')
    const before = chatSnapshot.value
    try {
      chatSnapshot.value = { transcriptView: 'standard', collapseTiming: 'completion', foldedReplies: 'final' }
      await button('presetCollapse').props.onClick()
      assert.equal(values.at(-1).success, 'visibilityPreset')
      chatSnapshot.user = { transcriptView: 'standard' }
      await button('resetDisplay').props.onClick()
      assert.equal(values.at(-1).message, 'visibilityUnconfirmed', 'a reset must drop overrides, even those equal to defaults')
    } finally {
      chatSnapshot.value = before
      delete chatSnapshot.user
    }
    await button('resetDisplay').props.onClick()
    assert.equal(values.at(-1).success, 'visibilityReset')
  } finally {
    for (const cleanup of cleanups) cleanup()
    Object.assign(react, hooks)
    chatView.schema = chatSchema(true)
    chatScope.mutate = originalChatMutate
  }
  assert.equal(mirrorListeners.size, 0, 'unmount releases the shared mirror subscription')
}

// --- v1.2.1: the number input is clamped, not just decorated ---------------
// `min`/`max` are only HTML attributes; the host accepts any number the patch
// carries, so an out-of-range value typed by hand would be saved verbatim.
const numberInputs = findNodes(container, (node) => node.type === 'input' && node.props?.type === 'number')
assert.ok(numberInputs.length >= 2, 'expected the numeric fields to render')
const sentenceInput = numberInputs.find((node) => node.props.min === 0 && node.props.max === 10)
assert.ok(sentenceInput, 'the sentence cap must declare its bounds')
sentenceInput.props.onChange({ currentTarget: { value: '99' } })
assert.ok(
  Number.isInteger(moduleExports.__boundedNumber('99', 0, 10)) &&
    moduleExports.__boundedNumber('99', 0, 10) === 10,
  'an out-of-range number must be clamped to the declared maximum',
)
assert.equal(moduleExports.__boundedNumber('-4', 0, 10), 0, 'and to the minimum')
assert.equal(moduleExports.__boundedNumber('', 0, 10), undefined, 'an empty entry clears the field')

// The installed host, the browser bundle and npm can all be at different versions.
const version = (installed, latest, browser = installed) =>
  moduleExports.__versionInfo({ ok: true, version: installed, latest }, browser).kind
for (const [installed, latest, expected] of [
  ['1.9.9', '1.10.0', 'versionUpdate'], ['1.3.1', '1.3.0', 'versionAhead'],
  ['1.3.1', '1.3.1', 'versionLatest'], ['1.3.1+a', '1.3.1+b', 'versionLatest'],
  ['1.3.1-rc.10', '1.3.1-rc.2', 'versionAhead'], ['1.3.1-rc.2', '1.3.1', 'versionUpdate'],
  ['1.3.1', '1.3.1-rc.2', 'versionAhead'], ['1.3.1', '1.3.1-rc.02', 'versionInvalid'],
  ['1.3.1', null, 'versionInvalid'], ['1.3.1', 'banana', 'versionInvalid'],
]) assert.equal(version(installed, latest), expected)
assert.equal(version('1.2.1', '1.3.0', '1.3.1'), 'versionMismatch')
assert.equal(moduleExports.__versionInfo(null).kind, 'versionInvalid')
assert.equal(moduleExports.__versionInfo({ ok: false }).kind, 'versionInvalid')
assert.equal(moduleExports.__versionInfo({ ok: true, version: '1.3.1', error: 'offline' }, '1.3.1').kind, 'failed')

{
  const info = (fileVersion, extra) => moduleExports.__versionInfo({ ok: true, version: '1.10.4', fileVersion, ...extra }, '1.10.4')
  for (const [file, kind] of [['1.10.5', 'versionFilesNewer'], ['1.11.0-rc.1', 'versionFilesNewer'],
    ['1.9.9', 'versionFilesDiffer'], ['1.10.4-rc.1', 'versionFilesDiffer'], ['1.10.4+local', 'versionFilesDiffer']]) {
    assert.deepEqual(info(file, { latest: '2.0.0', errorCode: 'network' }), { kind, version: '1.10.4', fileVersion: file })
  }
  assert.equal(info('1.10.5', { version: '1.10.3' }).kind, 'versionMismatch')
  for (const file of [undefined, null, 'PRIVATE_FILE_DETAIL', '1.10.4', '1.02.1']) {
    assert.deepEqual(info(file, { latest: '2.0.0' }), { kind: 'versionUpdate', version: '2.0.0' })
  }
  for (const lang of ['zh', 'en']) {
    for (const key of ['versionFilesNewer', 'versionFilesDiffer']) {
      assert.match(messages[lang][key], /\{fileVersion\}/)
      assert.match(messages[lang][key], /\{version\}/)
    }
    for (const key of ['versionRefresh', 'versionRestart', 'versionReviewSource']) assert.ok(messages[lang][key])
  }
}

// Neither half may accept a registry string that the other half rejects.
{
  const original = globalThis.fetch
  try {
    for (const [valid, samples] of [
      [true, ['0.0.0', '1.2.3-0', '1.2.3-rc.2+win.01', '1.2.3-02a', '1.2.3+' + 'a'.repeat(250)]],
      [false, ['01.2.3', '1.03.1', '1.3.1-rc.02', '1.2.3+a+b', '1.2.3-rc..2', '1.2.3+', '1.2.3+' + 'a'.repeat(251)]],
    ]) {
      for (const sample of samples) {
        globalThis.fetch = async () => ({ ok: true, json: async () => ({ name: PLUGIN, version: sample }) })
        const result = await readLatestVersion(true)
        assert.equal(result.latest, valid ? sample : null, sample)
        assert.equal(result.errorCode, valid ? undefined : 'invalid', sample)
        assert.equal(version('1.2.3', sample) !== 'versionInvalid', valid, sample)
      }
    }
  } finally { globalThis.fetch = original }
}

// The real button sends just the interface version to the local Host. It
// must not call npm directly, even if two click events arrive in one render.
{
  const original = globalThis.fetch
  const localCalls = []
  try {
    globalThis.fetch = async (url, init) => {
      localCalls.push({ url, init })
      return { ok: true, json: async () => ({ ok: true, version: moduleExports.__version, latest: '2.0.0' }) }
    }
    await Promise.all([versionButton.props.onClick(), versionButton.props.onClick()])
    assert.equal(localCalls.length, 1, 'rapid clicks share one request')
    assert.equal(localCalls[0].url, `/dsh-interim-narration/meta?refresh=1&clientVersion=${encodeURIComponent(moduleExports.__version)}&checkFiles=1`)
    assert.ok(localCalls[0].init.signal instanceof AbortSignal)
    await versionButton.props.onClick()
    assert.equal(localCalls.length, 2, 'a completed lookup can be refreshed')
  } finally { globalThis.fetch = original }
}

{
  const latest = { ok: true, version: moduleExports.__version, latest: moduleExports.__version }
  const untrusted = 'PRIVATE_NETWORK_DETAIL'
  for (const [errorCode, kind] of [['timeout', 'versionTimeout'], ['limited', 'versionLimited'], ['service', 'versionService'],
    ['invalid', 'versionInvalid'], ['network', 'failed'], ['constructor', 'failed'], [undefined, 'failed']]) {
    const result = moduleExports.__versionInfo({ ...latest, error: untrusted, errorCode })
    assert.deepEqual(result, { kind }, 'do not echo raw errors, including those from old hosts')
    for (const lang of ['zh', 'en']) assert.ok(messages[lang][kind === 'failed' ? 'versionFailed' : kind])
  }
  assert.equal(moduleExports.__versionInfo({ ...latest, version: '0.0.1', error: untrusted, errorCode: 'timeout' }).kind,
    'versionMismatch', 'the running plugin version takes priority over npm')

  const attempts = [], events = []
  const check = moduleExports.__createVersionCheck(event => events.push(event), (url, { signal }) =>
    new Promise((resolve, reject) => attempts.push({ signal, resolve, reject })))
  assert.equal(attempts.length, 0, 'opening the settings never checks npm')
  const closed = check.run()
  assert.deepEqual(events, [{ kind: 'checking' }])
  check.close()
  assert.equal(attempts[0].signal.aborted, true, 'unmount aborts the pending check')
  const retry = check.run()
  attempts[1].resolve({ ok: true, json: async () => latest })
  await retry
  assert.equal(events.at(-1).kind, 'versionLatest')
  const accepted = events.length
  attempts[0].reject(new Error(untrusted))
  await closed
  assert.equal(events.length, accepted, 'a late error cannot overwrite a new result')
  const denied = check.run()
  attempts[2].resolve({ ok: false, status: 401 })
  await denied
  assert.deepEqual(events.at(-1), { kind: 'versionHostUnavailable' })
  const malformed = check.run()
  attempts[3].resolve({ ok: true, json: async () => { throw new SyntaxError(untrusted) } })
  await malformed
  assert.deepEqual(events.at(-1), { kind: 'versionInvalid' })
  const offline = check.run()
  attempts[4].reject(new Error(untrusted))
  await offline
  assert.deepEqual(events.at(-1), { kind: 'versionHostUnavailable' })
  for (const lang of ['zh', 'en']) assert.ok(messages[lang].versionHostUnavailable)
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_NETWORK_DETAIL/)
  check.close()
}

// A slow body may finish even after abort. A timeout unlocks the button but
// must not let that stale body overwrite the result of a successful retry.
{
  const original = { setTimeout, clearTimeout }
  const timers = new Map()
  const events = []
  let complete, signal
  const check = moduleExports.__createVersionCheck(event => events.push(event), async (_, options) => {
    if (!signal) {
      signal = options.signal
      return { ok: true, json: () => new Promise(resolve => { complete = resolve }) }
    }
    return { ok: true, json: async () => ({ ok: true, version: moduleExports.__version, latest: moduleExports.__version }) }
  })
  try {
    globalThis.setTimeout = (callback, ms) => { timers.set(callback, ms); return callback }
    globalThis.clearTimeout = handle => timers.delete(handle)
    const slow = check.run()
    await Promise.resolve()
    assert.deepEqual([...timers.values()], [10000])
    timers.keys().next().value()
    assert.equal(signal.aborted, true)
    assert.equal(timers.size, 0)
    assert.equal(events.at(-1).kind, 'versionTimeout')
    await check.run()
    complete({ ok: true, version: '0.0.1', latest: '9.9.9' })
    await slow
    assert.deepEqual(events.map(event => event.kind), ['checking', 'versionTimeout', 'checking', 'versionLatest'])
    assert.equal(timers.size, 0, 'a completed retry cleans up its timer')
  } finally {
    check.close()
    Object.assign(globalThis, original)
  }
}

// The real tab controller, with explicitly ordered network completions. No
// real host calls, archive writes or timing assumptions in these tests.
const { createFoldControl, foldAllowed } = moduleExports.__fold
const clean = { ok: true, state: 'original', canApply: true, canRevert: false }
const patched = { ok: true, state: 'patched', canApply: false, canRevert: true }
assert.equal(foldAllowed(clean, 'apply'), true)
assert.equal(foldAllowed(patched, 'revert'), true)
for (const invalid of [null, { ok: true, state: 'original' }, { ok: true, state: 'patched' },
  { ...clean, ok: false }, { ...clean, canRevert: true }, { ...patched, state: 'mixed' },
  { ...clean, state: 'unknown' }, { ...patched, canRevert: false }, { ...clean, canApply: 1 }]) {
  assert.equal(foldAllowed(invalid, 'apply'), false)
  assert.equal(foldAllowed(invalid, 'revert'), false)
}
const requests = [], notices = []
const control = createFoldControl(value => notices.push(value), (url, options) => new Promise((resolve, reject) => {
  assert.equal(url, '/dsh-interim-narration/fold-patch')
  requests.push({ options, reject, answer: (data, ok = true) => resolve({ ok, json: async () => data }) })
}))
const firstLoad = control.open()
control.close()
assert.equal(requests[0].options.signal.aborted, true)
const secondLoad = control.open()
requests[1].answer(clean)
await secondLoad
requests[0].answer(patched)
await firstLoad
assert.deepEqual(notices.at(-1).status, clean, 'stale GET must not overwrite the new tab')
const writing = control.change('apply')
assert.equal(requests[2].options.method, 'POST')
control.close()
await control.open()
await control.refresh()
await control.change('apply')
await control.change('revert')
assert.equal(notices.at(-1).kind, 'saving')
assert.equal(requests.length, 3, 'switching tabs must keep the write lock')
requests[2].answer({ ...patched, action: 'apply', changed: true })
await writing
assert.equal(notices.at(-1).kind, 'saved')
const interrupted = control.change('revert')
requests[3].reject(new Error('connection dropped'))
await interrupted
assert.equal(notices.at(-1).kind, 'unconfirmed')
await control.change('revert')
assert.equal(requests.length, 4, 'a lost reply must never replay a write')
const recheck = control.refresh()
assert.equal(requests[4].options.method ?? 'GET', 'GET')
requests[4].answer({ ...clean, state: 'unknown', canApply: false })
await recheck
await control.change('apply')
assert.equal(requests.length, 5, 'unsupported hosts remain read-only')
const failure = control.refresh()
requests[5].reject(new Error('offline'))
await failure
assert.equal(notices.at(-1).kind, 'unavailable')
control.close()

// The same projection that runs in DSH supplies the dock contract. Exercise
// the slot boundary, not just a second copy of its decision logic.
{
  const dock = registered['conversation.input.dock']
  assert.equal(dock.options.id, 'interim-narration-progress')
  const { key, progressVisible, progressLabels, hasLiveReply } = moduleExports.__progress
  assert.equal(key, PROGRESS_KEY)
  const s = { sessionId: 'main', running: true, openState: 'open', removed: false, subagent: null }
  const cfg = value => ({ ...snapshot, value: { ...snapshot.value, ...value } })
  const partial = blocks => ({ legacy: { partial: { turn: 1, step: 2, blocks } } })
  assert.equal(hasLiveReply(partial([{ kind: 'reasoning' }, { kind: 'text', text: ' ' }])), false)
  assert.equal(hasLiveReply(partial([{ kind: 'text', text: '已有回复' }])), true)
  let state = progressProjection.init({})
  const emit = (type, data) => {
    state = progressProjection.apply(state, { type, time: 1234, data: { turn: 1, step: 1, ...data } })
    return progressProjection.wire.view(state)
  }
  const props = {
    session: s, sessionId: s.sessionId,
    useProjection(name) { assert.equal(name, PROGRESS_KEY); return progressProjection.wire.view(state) },
    useChat: selector => selector(partial([])),
  }
  function current(overrides = {}, target = dock, t) {
    const entry = target.Component({ ...props, ...overrides })
    const strip = entry && entry.type(entry.props)
    return strip && strip.type(t ? { ...strip.props, t } : strip.props)
  }
  const tool = (id, name = 'read') => ({ type: 'tool-call', id, name, arguments: 'DO_NOT_RENDER' })
  const note = { type: 'text', text: '已查到两份记录。' }
  const msg = (step, ...content) => emit('assistant/message', { step, message: { content } })
  emit('turn/start')
  assert.equal(current(), null)
  const row = msg(1, { type: 'text', text: 'OK!' }, tool('r1'), tool('r2'))
  const visible = (changes = {}, batch = row) => progressVisible(s, cfg(changes), batch, false)
  assert.equal(visible(), true, 'silent tool progress does not depend on prompting')
  assert.equal(visible({ reminder: false, enforce: false }), true)
  assert.equal(visible({ enabled: false }), false)
  assert.equal(visible({ liveProgress: false }), false)
  const narrated = { ...row, narrated: true, graceStartedAt: null }
  assert.equal(visible({}, narrated), false, 'narrated batches remain hidden by default')
  assert.equal(visible({ longWaitProgress: true }, narrated), true, 'opted-in batches can start the long wait timer')
  for (const changes of [{ enabled: false }, { liveProgress: false }, { longWaitProgress: 'yes' }]) {
    assert.equal(visible({ longWaitProgress: true, ...changes }, narrated), false)
  }
  assert.equal(visible({ longWaitProgress: true }, { ...narrated, narrated: undefined }), false)
  assert.equal(visible({ longWaitProgress: true }, { ...narrated, done: 1, cancelled: 1 }), true)
  assert.equal(visible({ longWaitProgress: true }, { ...narrated, done: 2, cancelled: 1 }), false)
  assert.equal(progressVisible(s, cfg({ longWaitProgress: true }), narrated, true), false)
  assert.equal(visible({ announcePlan: false, minToolCalls: 10 }), true)
  assert.equal(visible({ announcePlan: false, minToolCalls: 1 }), true)
  assert.equal(visible({}, { ...row, done: 3 }), false)
  assert.equal(visible({}, { ...row, failed: 1 }), false)
  for (const cancelled of [-1, 0.5, 1, '1', null]) {
    assert.equal(visible({}, { ...row, cancelled }), false, 'invalid cancelled count')
  }
  assert.equal(visible({}, { ...row, done: 1, failed: 1, cancelled: 1 }), false)
  const legacy = { ...row }
  delete legacy.cancelled
  delete legacy.previous
  delete legacy.pendingCounts
  assert.equal(visible({}, legacy), true, 'a host without the cancelled counter still works')
  assert.equal(visible({}, { ...row, total: NaN }), false)
  for (const graceStartedAt of [-1, 1.5, row.startedAt + 1, 'private']) {
    assert.equal(visible({}, { ...row, graceStartedAt }), false)
  }
  assert.equal(progressVisible(s, { ...snapshot, status: 'loading' }, row, false), false)
  const child = { ...s, subagent: { address: {} } }
  assert.equal(progressVisible(child, cfg({ subagents: 'skip' }), row, false), false)
  assert.equal(progressVisible(child, cfg({ subagents: 'inherit' }), row, false), true)
  for (const override of [{ sessionId: 'other' }, { session: { ...s, running: false } },
    { session: { ...s, removed: true } }, { session: { ...s, openState: 'error' } },
    { useProjection: undefined }, { useChat: undefined }, { useProjection: () => undefined },
    { useChat: select => select(partial([{ kind: 'text', text: '结果' }])) }]) {
    assert.equal(current(override), null, 'missing data, stale sessions and live replies hide the strip')
  }
  assert.ok(current(), 'silent batch has a progress strip')
  // 0.4 publishes streaming assistant nodes, not legacy.partial. Only the
  // visible reply after this batch can take over from live tool progress.
  const prose = [{ kind: 'text', text: '已核对两份记录。' }]
  const modern = ({ turn = 1, step = 2, status = 'running', visibility = 'visible', blocks = prose } = {}) => {
    const data = { turn, step, status, blocks }
    return {
      timeline: { turnOrder: [turn], turns: new Map([[turn, { steps: [{ step, data: new Map([['assistant-step', data]]) }] }]]) },
      locations: { getStep: (t, n) => t === turn && n === step ? ['a'] : [] },
      nodes: new Map([['a', { kind: 'assistant-step', visibility, data }]]),
    }
  }
  const withChat = chat => current({ useChat: select => select(chat) })
  assert.equal(withChat(modern()), null, '0.4 visible streaming reply replaces the strip')
  // The strip must not disappear on “正在” and return on “正在处理”. Each
  // prefix is a frame; the block split need not follow a word boundary.
  const streamText = text => ({ kind: 'text', text })
  const privateBlock = { kind: 'reasoning', get text() { throw new Error('not visible prose') } }
  const streamingTool = { kind: 'tool-call', get text() { throw new Error('not a text block') } }
  const formats = [blocks => modern({ blocks }), partial]
  // A hidden dock has no use for a reply. It must still call its hooks in
  // the same order, and inspect the current reply again on re-enabling.
  {
    const saved = scope.getSnapshot
    const hooks = { store: react.useSyncExternalStore, effect: react.useEffect }
    let expectedHooks, settings, log
    try {
      scope.getSnapshot = () => settings
      react.useSyncExternalStore = (...args) => { log.push('settings'); return hooks.store(...args) }
      react.useEffect = (...args) => { log.push('effect'); return hooks.effect(...args) }
      for (const format of formats) {
        let reads = 0, lookups = 0
        const stream = format([{ kind: 'text', get text() { reads++; return '已返回 3 份。' } }])
        const reply = new Proxy(stream, { get(target, key) { lookups++; return target[key] } })
        function render(form, batch = row, session = s, chat = reply) {
          settings = form
          log = []
          const entry = dock.Component({ ...props, session,
            useProjection: () => { log.push('projection'); return batch },
            useChat: select => { log.push('chat'); return select(chat) },
            useMobile: () => { log.push('mobile'); return false },
          })
          const strip = entry.type(entry.props)
          expectedHooks ??= log
          assert.deepEqual(log, expectedHooks, 'never skip a hook when the strip switches off')
          return strip
        }
        assert.equal(render(cfg({})), null)
        assert.ok(reads > 0, 'an eligible strip must yield to actual prose')
        const before = reads, priorLookups = lookups
        for (const args of [
          [cfg({ enabled: false })], [cfg({ liveProgress: false })], [{ ...snapshot, status: 'loading' }],
          [cfg({ subagents: 'skip' }), row, child], [cfg({}), narrated],
          [cfg({ longWaitProgress: true }), { ...narrated, cancelled: 1, done: row.total }],
          [cfg({}), null], [cfg({}), { ...row, total: 0 }], [cfg({}), row, { ...s, removed: true }],
          [cfg({}), row, { ...s, openState: 'error' }],
        ]) {
          assert.equal(render(...args), null)
          assert.equal(reads, before, 'ineligible progress must not inspect live reply text')
          assert.equal(lookups, priorLookups, 'ineligible progress must not look up chat nodes')
        }
        assert.equal(render(cfg({})), null, 'the same reply still takes over when the strip is re-enabled')
        assert.ok(reads > before)
        const resumed = reads
        assert.equal(render(cfg({ longWaitProgress: true }), narrated), null)
        assert.ok(reads > resumed, 'the long-wait opt-in must resume reply detection')
        assert.ok(render(cfg({}), row, s, format([streamText('稍等。')])))
        assert.equal(render(cfg({})), null)
      }
    } finally {
      scope.getSnapshot = saved
      react.useSyncExternalStore = hooks.store
      react.useEffect = hooks.effect
    }
  }
  for (const format of formats) {
    for (const text of waits) {
      // Include partial contractions, punctuation and every possible text-block seam.
      for (let end = 1; end <= text.length; end++) {
        for (let cut = 0; cut <= end; cut++) {
          const blocks = [streamText(text.slice(0, cut)), privateBlock, streamText(text.slice(cut, end))]
          assert.equal(hasLiveReply(format(blocks), row), false, `early handoff: ${text} at ${end}, split ${cut}`)
        }
      }
      assert.ok(withChat(format([streamText(text), streamingTool])))
    }
    for (const text of updates) {
      assert.equal(withChat(format([streamText(text)])), null, `waiting ended: ${text}`)
    }
    for (const [middle, tail, expected] of [['No', '', true], ['正在', '处理', true], ['稍等。', '请稍候。', false]]) {
      const blocks = [streamText('继续。'), streamingTool, streamText(middle), streamingTool, streamText(tail)]
      assert.equal(hasLiveReply(format(blocks), row), expected, `second call closes ${middle}`)
    }
    for (const filler of ['继续。', '正在处理，请稍等一下。', '好的 👍，我继续。', '……',
      '我正在处理，请稍候。', 'I am working on it.', "I'm working on it. Please wait.", 'I’m working on it.',
      'OK, working on it.', 'Sure! Continuing.', 'Now the next part.', 'Got it. Please wait.']) {
      let prefix = ''
      for (const char of filler) {
        prefix += char
        const blocks = [privateBlock, streamText(prefix.slice(0, 2)), streamText(prefix.slice(2))]
        assert.equal(hasLiveReply(format(blocks), row), false, `premature handoff at ${JSON.stringify(prefix)}`)
      }
      assert.ok(withChat(format([streamText(filler), streamingTool])), 'filler before a tool keeps the strip')
    }
    for (const reply of ['否', '42', '0', 'No.', 'Yes', '差 2 元', '正在处理第 3 批', 'OK, working on item 2.',
      '我正在处理第 3 批。', 'I’m working on item 2.', 'I am working on item 2.', 'I.', 'I’m checking the totals.',
      'Next: verify the build.', '好，已核对金额。', '请稍等一下，剩 2 条。']) {
      assert.equal(withChat(format([streamText(reply)])), null, `handoff to ${reply}`)
    }
    assert.equal(withChat(format([streamText('继续。'), streamingTool, privateBlock, streamText('已返回 3 条。')])), null)
    assert.ok(withChat(format([streamText('好的。'), streamingTool, privateBlock, streamText('继续。')])))
    // A call closes the preceding text. The final frame before commit must
    // agree with the host, including short words which could still grow.
    for (const text of ['No', '正在', '好', '好，我继续', '明白了。', '现在处理下一部分。', '请稍候。',
      '可以，继续处理。', 'OK, now the next part.', 'Ｎｅｘｔ！', 'OK, working on item 2.', '已确认。',
      ' '.repeat(300) + 'OK', '……'.repeat(100), '继续。'.repeat(50), '。'.repeat(200) + '5']) {
      const expected = inspectStep({ content: [{ type: 'text', text }, { type: 'tool-call' }] }).narrated
      assert.equal(hasLiveReply(format([streamText(text), streamingTool]), row), expected, `host/stream drift: ${text}`)
    }
    const unread = { kind: 'text', get text() { throw new Error('long reply already took over') } }
    assert.equal(hasLiveReply(format([streamText('已查到结果。'.repeat(50)), unread]), row), true)
    assert.equal(hasLiveReply(format([streamText('。'.repeat(200)), streamText('42')]), row), true)
    // The sole letter may straddle a text-block seam beyond the short-note
    // buffer. Private blocks and empty chunks don't break a surrogate pair;
    // a tool call always does. A split emoji must not count as a word.
    for (const size of [126, 127, 128, 129, 256]) {
      for (const char of ['𠮷', '𝟙', '👍']) {
        const left = streamText('。'.repeat(size) + char[0]), right = streamText(char[1])
        const split = [left, streamText(''), privateBlock, right]
        for (const suffix of [[], [streamingTool]]) {
          assert.equal(hasLiveReply(format([...split, ...suffix]), row), char !== '👍', `split ${char} after ${size}`)
        }
        assert.equal(hasLiveReply(format([left, streamingTool, right]), row), false)
      }
    }
    assert.equal(hasLiveReply(format([streamText('请稍'), streamingTool, streamText('等一下。')]), row), true)
    assert.equal(hasLiveReply(format([streamText('One'), streamingTool, streamText('moment.')]), row), true)
    assert.equal(hasLiveReply(format([streamText('No\n')]), row), true, 'a newline ends the clause')
    assert.equal(hasLiveReply(format([streamText('正在处理，'), streamText('请稍等一下。')]), row), false)
  }
  assert.equal(withChat({ ...modern(), timeline: { turns: [] }, ...partial(prose) }), null,
    'hosts without a turn lookup can still use their legacy partial reply')
  for (const chat of [
    { ...modern(), timeline: { turns: {} } },
    { ...modern(), timeline: { turns: new Map([[1, { steps: {} }]]) } },
    modern({ turn: 2 }), modern({ step: 1 }), modern({ status: 'settled' }), modern({ status: 'interrupted' }),
    modern({ visibility: 'hidden' }), modern({ blocks: [{ kind: 'text', text: '  ' }] }),
    { ...modern({ visibility: 'hidden' }), ...partial(prose) },
    { ...modern({ turn: 2 }), ...partial(prose) },
    modern({ blocks: [{ kind: 'reasoning', get text() { throw new Error('private') } }, { kind: 'tool-call' }] }),
    { legacy: { partial: { turn: 0, step: 3, blocks: prose } } },
    { legacy: { partial: { turn: 1, step: 1, blocks: prose } } },
    { legacy: { partial: { blocks: prose } } },
    { legacy: { partial: { turn: 1, blocks: prose } } },
    { legacy: { partial: { turn: 1, step: '2', blocks: prose } } },
  ]) assert.ok(withChat(chat), 'unrelated, hidden or empty content must not suppress progress')
  const one = emit('tool/result', { message: { toolCallId: 'r2', isError: true } })
  const bar = findNodes(current(), n => n.type === 'progress')
  assert.equal(bar.length, 1)
  assert.equal(bar[0].props.value, 1)
  assert.equal(bar[0].props.max, 2)
  const mobile = current({ useMobile: () => true })
  const announcement = findNodes(mobile, node => node.props?.role === 'status')
  assert.equal(announcement.length, 1)
  assert.match(JSON.stringify(announcement[0]), /actionRead.*progressCount.*progressFailed/)
  assert.equal(findNodes(mobile, node => node.type === 'progress' || typeof node.type === 'function').length, 0,
    'narrow view keeps the accessible counts, not the extra meter or timer')
  const done = emit('tool/result', { message: { toolCallId: 'r1' } })
  assert.equal(findNodes(current(), n => n.type === 'progress').length, 0)
  const cancelled = { ...row, done: 1, cancelled: 1 }
  const cancelledMobile = current({ useMobile: () => true, useProjection: () => cancelled })
  assert.match(JSON.stringify(cancelledMobile), /progressCancelled/)
  assert.doesNotMatch(JSON.stringify(cancelledMobile), /progressFailed/)
  // The host offers the entire conversation width. Both the strip itself
  // and every wrapped line must be centered without fixed screen offsets.
  for (const strip of [mobile, current(), current({ useProjection: () => one })]) {
    const { style } = strip.props
    assert.equal(style.width, 'fit-content')
    assert.equal(style.maxWidth, '100%')
    assert.equal(style.boxSizing, 'border-box')
    assert.equal(style.marginInline, 'auto')
    assert.equal(style.justifyContent, 'center')
    assert.equal(style.textAlign, 'center')
    assert.equal(style.flexWrap, 'wrap')
  }
  for (const lang of ['zh', 'en']) {
    const t = key => messages[lang][key]
    const labels = progressLabels(t, one)
    assert.match(labels.count, /1\/2/)
    assert.match(labels.phase, lang === 'zh' ? /还有 1 次调用未返回/ : /1 pending/i)
    assert.match(progressLabels(t, row).phase, lang === 'zh' ? /已发起 2 次调用/ : /2 calls requested/i)
    assert.equal(progressLabels(t, done).phase, '', 'a completed batch should not say it is still working')
    assert.match(labels.failed, /1/)
    assert.equal(labels.cancelled, '')
    assert.equal(progressLabels(t, legacy).cancelled, '')
    const mixed = progressLabels(t, { ...done, cancelled: 1 })
    assert.match(mixed.failed, /1/)
    assert.equal(mixed.cancelled, lang === 'zh' ? '1 次取消' : 'Cancelled: 1')
    assert.equal(mixed.waiting, '', 'a cancelled batch may be draining, not awaiting another answer')
    assert.equal(labels.waiting, '')
    assert.ok(progressLabels(t, done).waiting)
    assert.equal(progressLabels(t, { ...done, categories: ['DO_NOT_RENDER'] }).action, t('actionOther'))
    const multi = progressLabels(t, { ...done, categories: ['read', 'find', 'command'] }).action
    assert.ok(multi.includes(t('actionRead')) && multi.includes(t('actionFind')) && !multi.includes(t('actionCommand')))
    assert.doesNotMatch(multi, /\{\w+\}|undefined/)
    assert.doesNotMatch(JSON.stringify(labels), /DO_NOT_RENDER|\{\w+\}|undefined/)
  }
  const next = msg(2, { type: 'text', text: '我继续。正在处理。' }, tool('check', 'grep'))
  const nextMobile = current({ useMobile: () => true })
  assert.ok(nextMobile, 'two empty transitions cannot suppress the next batch')
  for (const strip of [nextMobile, current()]) {
    const announcements = findNodes(strip, n => n.props?.role === 'status')
    assert.equal(announcements.length, 1)
    assert.match(JSON.stringify(strip), /progressPrevious/)
    assert.match(JSON.stringify(announcements[0]), /progressCurrent.*progressRequestedOne/)
    assert.doesNotMatch(JSON.stringify(announcements[0]), /progressPrevious|progressFailed/)
  }
  assert.doesNotMatch(JSON.stringify(nextMobile), /DO_NOT_RENDER/)
  for (const lang of ['zh', 'en']) {
    const t = key => messages[lang][key]
    const labels = progressLabels(t, next)
    assert.equal(labels.action, t('actionFind'))
    assert.equal(labels.failed, '')
    assert.ok(labels.previous.includes(t('actionRead')))
    assert.match(labels.previous, lang === 'zh' ? /上批.*2.*1 次报错/ : /previous.*2.*errors: 1/i)
    const cancelledPrevious = { ...next.previous, failed: 0, cancelled: 1 }
    assert.match(progressLabels(t, { ...next, previous: cancelledPrevious }).previous,
      lang === 'zh' ? /1 次取消/ : /cancelled: 1/i)
    assert.equal(progressLabels(t, legacy).previous, '')
    for (const bad of [{ categories: null }, { total: 'private' }, { failed: 6 }, { cancelled: -1 }]) {
      assert.equal(progressLabels(t, { ...next, previous: { ...next.previous, ...bad } }).previous, '')
    }
    assert.doesNotMatch(labels.previous, /成功|success|\{\w+\}|undefined/i)
  }
  emit('tool/result', { step: 2, message: { toolCallId: 'check' } })
  msg(3, note, tool('r3'))
  assert.equal(current(), null, 'the assistant has already reported this batch')
  msg(4, tool('r4', 'DO_NOT_RENDER'))
  assert.ok(current(), 'silence after an intervening note is a fresh batch')
  assert.doesNotMatch(JSON.stringify(current()), /DO_NOT_RENDER/)
  msg(5, note)
  assert.equal(current(), null, 'answer clears before turn/end')
  msg(6, tool('short-final'))
  assert.ok(current())
  msg(7, { type: 'text', text: 'OK!' })
  assert.equal(current(), null, 'even an acknowledgement is final once committed without a tool')
  // A mixed batch must show what is still outstanding, even when the last
  // tool was hidden by the two-label limit on the initial batch title.
  msg(8, tool('prior-read'))
  emit('tool/result', { step: 8, message: { toolCallId: 'prior-read' } })
  const all = msg(9, tool('private-a'), tool('private-b', 'grep'), tool('private-c', 'pwsh'))
  const pair = emit('tool/result', { step: 9, message: { toolCallId: 'private-b', isError: true } })
  const last = emit('tool/result', { step: 9, message: { toolCallId: 'private-a', isError: true },
    error: { name: 'AbortError', code: 'ABORTED' } })
  const returned = emit('tool/result', { step: 9, message: { toolCallId: 'private-c' } })
  for (const lang of ['zh', 'en']) {
    const zh = lang === 'zh'
    const t = key => messages[lang][key]
    const labels = batch => progressLabels(t, batch)
    assert.match(t('liveProgressHint'), zh ? /未返回.*类别/ : /categories.*pending/i)
    assert.deepEqual(labels(all).pendingKinds, [])
    assert.deepEqual(labels(one).pendingKinds, [], 'one kind already has an action label')
    assert.deepEqual(labels(returned).pendingKinds, [])
    assert.deepEqual(labels(pair).pendingKinds, zh ? ['文件读取 1 次', '命令执行 1 次'] : ['File reads (1)', 'Commands (1)'])
    assert.deepEqual(labels(last).pendingKinds, zh ? ['命令执行 1 次'] : ['Commands (1)'])
    assert.deepEqual(labels({ ...last, categories: ['read', 'find', 'other'] }).pendingKinds,
      zh ? ['其他工具 1 次'] : ['Other tools (1)'])
    const many = { ...pair, categories: ['read', 'find', 'web', 'command', 'other'],
      total: 8, turnTotal: 9, pendingCounts: [0, 1, 2, 3, 1] }
    assert.deepEqual(labels(many).pendingKinds, zh ? ['内容检索 1 次', '联网查询 2 次', '其余共 4 次']
      : ['Search (1)', 'Web lookup (2)', 'Other calls (4)'])
    for (const invalid of [undefined, null, 'private', [], [1], [0, 0, 0], [1, 0, 1], [2, 0, -1],
      [0.5, 0.5, 0], [0, 0, '1'], [, 0, 1], [0, 0, 1, 0]]) {
      const fallback = labels({ ...last, pendingCounts: invalid })
      assert.deepEqual(fallback.pendingKinds, [])
      assert.equal(fallback.phase, t('progressPending').replace('{count}', '1'))
    }
    for (const categories of [['read', 'read', 'web'], ['read', 'find', 'DO_NOT_RENDER']]) {
      const fallback = labels({ ...last, categories })
      assert.deepEqual(fallback.pendingKinds, [])
      assert.doesNotMatch(JSON.stringify(fallback), /DO_NOT_RENDER/)
    }
    assert.deepEqual(labels({ ...pair, pendingCounts: [0, 0, 2] }).pendingKinds, [], 'too many zero categories')
    for (const narrow of [true, false]) {
      const strip = current({ useProjection: () => last, useMobile: () => narrow }, dock, t)
      const live = findNodes(strip, n => n.props?.role === 'status')
      assert.equal(live.length, 1)
      assert.equal(live[0].props['aria-atomic'], true)
      const status = JSON.stringify(live[0].children)
      assert.match(status, zh ? /本批已返回 2\/3.*1 次报错.*1 次取消.*未返回：.*命令执行 1 次/
        : /Returned 2\/3.*Errors: 1.*Cancelled: 1.*Pending:.*Commands \(1\)/)
      assert.doesNotMatch(status, /文件读取|内容检索|File reads|Search|等待助手|Waiting for|成功|success/i)
      assert.doesNotMatch(JSON.stringify(strip), /private-|DO_NOT_RENDER|pwsh|grep|undefined|\{count\}/)
      assert.equal(findNodes(strip, n => n.type === 'progress').length, narrow ? 0 : 1)
    }
  }
  emit('turn/end')
  assert.equal(current(), null)

  // Exercise the real timer callbacks without a wall-clock wait. Cleanup must
  // cancel both the first-paint grace period and the separate elapsed clock.
  const clock = { now: Date.now, setTimeout, clearTimeout, setInterval, clearInterval }
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  const hooks = { useEffect: react.useEffect, useState: react.useState }
  const pending = new Map()
  let now = 50000, wallJump = 0, cleanup, nextValue
  try {
    Date.now = () => now + wallJump
    Object.defineProperty(globalThis, 'performance', { configurable: true,
      value: { timeOrigin: 50000, now: () => now - 50000 } })
    globalThis.setTimeout = (callback, ms) => {
      assert.equal(pending.size, 0, 'only one wake-up should be outstanding')
      pending.set(ms, () => { pending.delete(ms); callback() })
      return ms
    }
    globalThis.setInterval = () => assert.fail('a fixed interval drifts after remounting or a delayed tick')
    globalThis.clearTimeout = globalThis.clearInterval = id => pending.delete(id)
    react.useEffect = run => { cleanup = run() }
    react.useState = init => [typeof init === 'function' ? init() : init, v => { nextValue = v }]
    const start = now
    const fresh = { ...row, startedAt: start }
    delete fresh.graceStartedAt // older hosts only send the current batch clock
    const show = batch => current({ useProjection: () => batch })
    let waitState = progressProjection.apply(progressProjection.init({}), { type: 'turn/start', data: { turn: 1 } })
    waitState = progressProjection.apply(waitState, { type: 'assistant/message', time: start,
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '好的，稍等一下。' }, tool('wait')] } } })
    snapshot.value.longWaitProgress = true
    assert.equal(show(progressProjection.wire.view(waitState)), null)
    assert.deepEqual([...pending.keys()], [500], 'an empty wait must not send the strip down the 30-second path')
    cleanup()
    snapshot.value.longWaitProgress = false
    assert.equal(show(fresh), null, 'do not flash the strip on quick calls')
    assert.equal(pending.size, 1)
    cleanup()
    assert.equal(pending.size, 0, 'an answer arriving early cancels the reveal')
    // Returning to a running session must not restart either clock.
    assert.equal(show({ ...fresh, startedAt: now - 420 }), null)
    const revealWait = [...pending.keys()]
    cleanup()
    const returning = findNodes(show({ ...fresh, startedAt: now - 9800 }), n => typeof n.type === 'function')[0]
    assert.equal(returning.type(returning.props), null)
    const elapsedWait = [...pending.keys()]
    cleanup()
    assert.deepEqual({ revealWait, elapsedWait }, { revealWait: [80], elapsedWait: [200] },
      'schedule only the remaining time to the 500ms reveal and the 10s elapsed label')
    const resumed = { ...fresh, step: 2, turnTotal: 3, startedAt: now - 100, graceStartedAt: now - 12000 }
    const continued = show(resumed)
    assert.ok(continued, 'on return a new batch must not hide a strip that was already visible')
    const clockNode = findNodes(continued, n => typeof n.type === 'function')[0]
    assert.equal(clockNode.type(clockNode.props), null, 'the first batch must not inflate elapsed seconds')
    assert.deepEqual([...pending.keys()], [9900])
    cleanup()
    assert.equal(show({ ...resumed, graceStartedAt: now - 450 }), null)
    assert.deepEqual([...pending.keys()], [50], 'two very short batches share one delay')
    cleanup()
    assert.ok(show({ ...resumed, graceStartedAt: null }), 'after an earlier error the strip stays visible')
    assert.equal(pending.size, 0)
    assert.equal(show({ ...fresh, done: 1, cancelled: 1 }), null, 'cancelling does not trigger a red flash')
    assert.deepEqual([...pending.keys()], [500])
    cleanup()
    assert.ok(show({ ...fresh, done: 1, failed: 1 }), 'failures bypass the grace period')
    assert.equal(pending.size, 0, 'an error does not need a delayed second reveal')
    assert.equal(show({ ...fresh, startedAt: now + 60000 }), null)
    assert.deepEqual([...pending.keys()], [500], 'a clock ahead of the browser cannot extend the reveal delay')
    cleanup()
    assert.equal(show(fresh), null)
    now += 500
    pending.get(500)()
    assert.equal(nextValue, true)
    cleanup()
    const elapsed = findNodes(show(fresh), n => typeof n.type === 'function')[0]
    assert.equal(elapsed.type(elapsed.props), null, 'short batches have no elapsed label')
    assert.deepEqual([...pending.keys()], [9500], 'no unnecessary tick at five seconds')
    wallJump = 60000
    now += 9500
    pending.get(9500)()
    assert.equal(nextValue, 10, 'a system clock adjustment must not add a minute to the running batch')
    assert.deepEqual([...pending.keys()], [5000])
    wallJump = -60000
    now += 12750
    pending.get(5000)()
    assert.equal(nextValue, 22, 'a throttled tab reads actual elapsed seconds instead of replaying ticks')
    assert.deepEqual([...pending.keys()], [2250], 'the next tick realigns to the 25s boundary')
    cleanup()
    assert.equal(pending.size, 0, 'unmount cancels a rescheduled tick')
    const elapsedLabel = elapsed.type(elapsed.props)
    assert.equal(elapsedLabel.props['aria-live'], 'off', 'timer must not repeatedly interrupt screen readers')
    assert.match(elapsedLabel.children[0], /progressElapsed/, 'known desktop start stays exact on clock rollback')
    assert.notEqual(elapsedLabel.props.style?.marginInlineStart, 'auto', 'timer must not push the group to the left')
    cleanup()
    assert.equal(pending.size, 0, 'the elapsed clock stops on unmount')
    wallJump = 60000
    const corrected = { ...row, turn: 2, startedAt: now, graceStartedAt: now }
    assert.equal(show(corrected), null, 'a clock jump before first observation must not skip the grace period')
    assert.deepEqual([...pending.keys()], [500])
    cleanup()
    now += 10000
    const correctedClock = findNodes(show(corrected), n => typeof n.type === 'function')[0]
    const correctedLabel = correctedClock.type({ ...correctedClock.props, t: key => messages.en[key] })
    assert.match(correctedLabel.children[0], /at least 10s/)
    cleanup()
    wallJump = 0

    moduleExports.apply(ctx)
    const forwardedDock = registered['conversation.input.dock']
    const forwarded = { ...row, startedAt: now - 60000, graceStartedAt: now - 60000 }
    assert.equal(current({ useProjection: () => forwarded }, forwardedDock), null,
      'a browser visiting a localhost tunnel must not assume it shares the Host clock')
    assert.deepEqual([...pending.keys()], [500])
    cleanup()

    // A remote Host can be ahead OR behind. Neither timestamp is a duration.
    // Observe through the real dock, including a remount and a new batch.
    moduleExports.apply({ ...ctx, get: name => name === 'connection' ? { isLoopback: false } : undefined })
    const remoteDock = registered['conversation.input.dock']
    for (const skew of [-60000, 60000]) {
      const id = `remote-${skew}`
      const remote = (batch, sessionId = id) => current({ sessionId, session: { ...s, sessionId },
        useProjection: () => batch }, remoteDock)
      const stamp = now + skew
      const first = { ...row, startedAt: stamp, graceStartedAt: stamp }
      assert.equal(remote(first), null, 'a remote clock cannot skip the reveal delay')
      assert.deepEqual([...pending.keys()], [500])
      cleanup()
      now += 420
      snapshot.value.liveProgress = false
      assert.equal(remote({ ...first, done: 1 }), null)
      assert.equal(pending.size, 0, 'a disabled strip must not schedule a reveal')
      snapshot.value.liveProgress = true
      assert.equal(remote({ ...first, done: 1 }), null)
      assert.deepEqual([...pending.keys()], [80], 're-enabling the same batch reuses the time already observed')
      cleanup()
      now += 80
      const active = findNodes(remote(first), n => typeof n.type === 'function')[0]
      assert.equal(active.type(active.props), null)
      assert.deepEqual([...pending.keys()], [9500])
      now += 9500
      pending.get(9500)()
      assert.equal(nextValue, 10, 'remote elapsed is measured from observation, not wall-clock subtraction')
      cleanup()
      const remount = findNodes(remote({ ...first, done: 2 }), n => typeof n.type === 'function')[0]
      const label = remount.type({ ...remount.props, t: key => messages.zh[key] })
      assert.match(label.children[0], /至少.*10 秒/)
      assert.equal(label.props['aria-live'], 'off')
      cleanup()
      assert.equal(remote(first, id + '-other'), null, 'equal timestamps in another session have their own delay')
      cleanup()
      const later = { ...first, startedAt: stamp + 10000, step: 2, turnTotal: 4 }
      const next = findNodes(remote(later), n => typeof n.type === 'function')[0]
      assert.equal(next.type(next.props), null, 'a new batch inherits the reveal, not elapsed time')
      assert.deepEqual([...pending.keys()], [10000])
      cleanup()
      // Replay the exact same identity, not an earlier batch with a different
      // step or start. A missing snapshot hides the strip but is not an end.
      now += 12000
      assert.equal(remote(undefined), null)
      const resumedClock = findNodes(remote(later), n => typeof n.type === 'function')[0]
      const resumedLabel = resumedClock.type({ ...resumedClock.props, t: key => messages.en[key] })
      assert.match(resumedLabel.children[0], /at least 12s/, 'a temporarily missing projection preserves elapsed time')
      cleanup()
      assert.equal(remote(null), null)
      const replay = findNodes(remote(later), n => typeof n.type === 'function')[0]
      assert.equal(replay.type(replay.props), null, 'a cleared projection forgets the very same batch clock')
      assert.deepEqual([...pending.keys()], [10000], 'elapsed starts over even when host timestamps reveal the strip')
      cleanup()
      // A first batch has no earlier Host time to justify immediate reveal.
      assert.equal(remote(null), null)
      assert.equal(remote(first), null)
      cleanup()
      now += 500
      assert.ok(remote(first))
      assert.equal(remote(null), null)
      assert.equal(remote(first), null, 'a cleared projection also forgets the same batch reveal deadline')
      assert.deepEqual([...pending.keys()], [500])
      cleanup()
      assert.equal(pending.size, 0)
    }

    // A note normally suppresses the strip. Opting in starts a new, per-batch
    // 30s deadline independent of the quiet grace period and error shortcut.
    const slow = { ...narrated, startedAt: now, categories: ['read', 'command'], pendingCounts: [1, 1] }
    const partialError = { ...slow, done: 1, failed: 1, pendingCounts: [0, 1] }
    const finished = { ...partialError, done: 2, pendingCounts: [0, 0] }
    const stripFor = (batch, target = dock, overrides = {}) => {
      const entry = target.Component({ ...props, useProjection: () => batch, ...overrides })
      return entry && entry.type(entry.props)
    }
    assert.equal(stripFor(slow), null)
    assert.equal(pending.size, 0)
    snapshot.value.longWaitProgress = true
    const quietKey = stripFor(fresh).props.key
    const slowKey = stripFor(slow).props.key
    assert.notEqual(slowKey, quietKey)
    assert.equal(stripFor(partialError).props.key, slowKey)
    assert.notEqual(stripFor({ ...slow, step: 2 }).props.key, slowKey)
    assert.equal(stripFor({ ...fresh, step: 2 }).props.key, quietKey)
    assert.equal(show(slow), null)
    assert.deepEqual([...pending.keys()], [30000])
    cleanup()
    assert.equal(pending.size, 0, 'a reply before the long wait cancels the timer')
    const offClock = { ...slow, startedAt: now - 120000 }
    const far = batch => current({ useProjection: () => batch }, remoteDock)
    assert.equal(far(offClock), null, 'remote wall time never fast-forwards the deadline')
    assert.deepEqual([...pending.keys()], [30000])
    cleanup()
    now += 29999
    snapshot.value.longWaitProgress = false
    assert.equal(far(offClock), null)
    assert.equal(pending.size, 0, 'turning off long waits does not start the ordinary 500ms delay')
    snapshot.value.longWaitProgress = true
    for (const batch of [partialError, finished]) {
      assert.equal(show(batch), null, 'an error or return cannot shorten the wait')
      assert.deepEqual([...pending.keys()], [1])
      cleanup()
    }
    assert.equal(far(offClock), null)
    assert.deepEqual([...pending.keys()], [1], 'switching back preserves the observed wait')
    now++
    pending.get(1)()
    assert.equal(nextValue, true)
    cleanup()
    for (const lang of ['zh', 'en']) {
      const t = key => messages[lang][key]
      const status = batch => {
        const strip = current({ useProjection: () => batch, useMobile: () => true }, dock, t)
        const live = findNodes(strip, n => n.props?.role === 'status')
        assert.equal(live.length, 1)
        assert.equal(findNodes(strip, n => n.type === 'progress' || typeof n.type === 'function').length, 0)
        return JSON.stringify(live[0].children)
      }
      assert.match(status(slow), lang === 'zh' ? /2 次调用未返回/ : /2 pending/)
      assert.match(status(partialError), lang === 'zh' ? /1 次报错.*命令执行 1 次/ : /Errors: 1.*Commands \(1\)/)
      assert.ok(status(finished).includes(t('progressWaiting')))
    }
    assert.ok(far(offClock))
    assert.ok(show({ ...partialError, failed: 0, cancelled: 1 }))
    assert.equal(show({ ...finished, cancelled: 1 }), null)
    assert.equal(stripFor(finished, dock, { useChat: select => select(modern()) }), null)
    assert.ok(stripFor(finished, dock, { useChat: select => select(modern({ blocks: [streamText('我正在处理。')] })) }))
    assert.equal(show({ ...slow, step: 2, startedAt: now }), null)
    assert.deepEqual([...pending.keys()], [30000], 'a new narrated batch starts a fresh wait')
    cleanup()
    assert.equal(show({ ...fresh, step: 3, startedAt: now }), null)
    assert.deepEqual([...pending.keys()], [500], 'returning to silence restarts the short grace window')
    cleanup()
    snapshot.value.longWaitProgress = false
    assert.equal(show(finished), null)
    assert.equal(pending.size, 0)

    // A fresh plugin instance starts with no remembered clocks. Revisit the
    // oldest of 64 sessions so the 65th must evict the second, not the first.
    mountDesktop({ ...ctx, get: undefined })
    const unknownDock = registered['conversation.input.dock']
    const observedBatch = { ...row, startedAt: now - 60000, graceStartedAt: now - 60000 }
    const observe = (id, batch = observedBatch) => {
      const sessionId = `clock-${id}`
      return current({ sessionId, session: { ...s, sessionId }, useProjection: () => batch }, unknownDock)
    }
    for (let id = 0; id < 64; id++) {
      assert.equal(observe(id), null, 'unknown connection starts with observation, not wall time')
      cleanup()
    }
    now += 10000
    assert.ok(observe(0))
    assert.equal(observe(64), null)
    cleanup()
    assert.ok(observe(0), 'recently revisited session survives eviction')
    assert.equal(observe(1), null, 'evicted session starts a fresh observation')
    cleanup()
    assert.equal(observe(0, { ...observedBatch, turn: 2 }), null, 'a new turn never inherits the previous reveal')
    cleanup()
    assert.equal(pending.size, 0)
  } finally {
    Date.now = clock.now
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
    else delete globalThis.performance
    for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) globalThis[key] = clock[key]
    Object.assign(react, hooks)
  }
}

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(moduleExports.__version, pkg.version, 'the client bundle must carry the package version')
console.log('client smoke: all assertions passed')
