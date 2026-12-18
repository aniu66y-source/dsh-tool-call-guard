import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import TYPERT from '../typert.host.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE = '@aniu66y/dsh-tool-call-guard'
const ROW_ID = 'tool-call-guard'
const STORAGE_KEY = `${PACKAGE}.statsRefresh`

const DEFAULT_SNAPSHOT = {
  status: 'ready',
  // The rc.3 projection of a legacy-only row: no retryDelayMs, the old array intact.
  value: { maxRetries: 2, retryDelaysMs: [500, 1500] },
  writable: true,
}

// The shape the real Host settings form projects: the schema default for
// statsRefresh is injected even when the raw profile row has no such key.
const REAL_SHAPE_SNAPSHOT = {
  status: 'ready',
  value: { maxRetries: 2, statsRefresh: 'eachBlock' },
  writable: true,
}
const OBSERVED_KEY = `${PACKAGE}.statsRefreshObserved`

function makeBrokenStorage() {
  return {
    getItem() { throw new Error('localStorage blocked') },
    setItem() { throw new Error('localStorage blocked') },
    removeItem() { throw new Error('localStorage blocked') },
  }
}

function baseReactMock() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useEffect() {},
    useRef(initial) {
      return { current: initial ?? null }
    },
    useState(initial) {
      const value = typeof initial === 'function' ? initial() : initial
      return [value, () => {}]
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }
}

function makeStorage(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
  }
}

/**
 * Timer shims: sleeps resolve immediately (through the real macrotask queue),
 * while intervals only record — tests fire their callbacks by hand.
 */
function makeTimers() {
  const record = { timeouts: [], intervals: new Map(), cleared: [], nextId: 1 }
  return {
    record,
    setTimeout(fn) {
      record.timeouts.push(true)
      return setTimeout(fn, 0)
    },
    clearTimeout(id) {
      clearTimeout(id)
    },
    setInterval(fn, ms) {
      const id = record.nextId
      record.nextId += 1
      record.intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) {
      if (record.intervals.delete(id)) record.cleared.push(id)
    },
  }
}

async function loadClient(reactMock = baseReactMock(), { storageSeed, storage } = {}) {
  const source = await readFile(path.join(root, 'client.js'), 'utf8')
  let definition
  const timers = makeTimers()
  const sessionStorage = storage ?? makeStorage(storageSeed)
  const windowShim = {
    __ModuleLoader__: {
      load(input) {
        definition = input
      },
    },
    localStorage: sessionStorage,
  }
  const sandbox = {
    window: windowShim,
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'client.js must call window.__ModuleLoader__.load')
  assert.equal(definition.id, PACKAGE)
  const factory = definition.factory
  assert.equal(typeof factory, 'function')
  const requested = []
  const module = factory((specifier) => {
    requested.push(specifier)
    if (specifier === 'react') return reactMock
    throw new Error(`unexpected require: ${specifier}`)
  })
  return { module, requested, timers, storage: sessionStorage }
}

function makeForm(snapshot, { setResult = true } = {}) {
  const calls = []
  return {
    calls,
    setResult,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: async (key, value) => {
      calls.push([key, value])
      return setResult
    },
    unset: async () => true,
  }
}

/** Remote mock for the toolCallGuard namespace; stats/watch behavior is injectable. */
function makeRemote({
  statsImpl,
  watchImpl,
} = {}) {
  const events = { mounts: [], statsCalls: 0, watchCalls: 0 }
  const ns = {
    stats: async () => {
      events.statsCalls += 1
      if (statsImpl) return statsImpl()
      return { ok: true, value: { totalBlocked: 0 } }
    },
    watch: async () => {
      events.watchCalls += 1
      if (watchImpl) return watchImpl()
      return null
    },
  }
  const remote = {
    toolCallGuard: ns,
    $mount: async (options) => {
      events.mounts.push(options)
    },
  }
  return { remote, events, ns }
}

function makeContext({ formSnapshot = DEFAULT_SNAPSHOT, form, remote } = {}) {
  const records = { locales: [], effects: [], injections: [], registrations: [], formIds: [], remoteGets: [] }
  const controller = form ?? makeForm(formSnapshot)
  const ctx = {
    locale: {
      register(ns, dicts) {
        records.locales.push({ ns, dicts })
        return () => {}
      },
      bind(ns) {
        return (key, params) => {
          const dicts = records.locales.find((entry) => entry.ns === ns)?.dicts ?? {}
          const template = String(dicts.zh?.[key] ?? key)
          if (params === undefined) return template
          return template.replace(/\{(\w+)\}/g, (_match, name) => String(params[name] ?? ''))
        }
      },
    },
    configForms: {
      get(id) {
        records.formIds.push(id)
        return controller
      },
    },
    effect(fn, label) {
      records.effects.push({ label, cleanup: fn() })
      return () => {}
    },
    slots: {
      inject(slot, callback) {
        records.injections.push(slot)
        callback()
        return () => {}
      },
      register(def, component) {
        records.registrations.push({ def, component })
        return () => {}
      },
    },
    get(name) {
      records.remoteGets.push(name)
      if (name === 'remote' && remote !== undefined) return remote
      return undefined
    },
  }
  return { ctx, records, form: controller }
}

function walk(node, visit) {
  if (node === null || node === undefined || node === false || node === true) return
  if (typeof node === 'string' || typeof node === 'number') {
    visit({ text: String(node) })
    return
  }
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node === 'object') {
    visit({ element: node })
    for (const child of node.children ?? []) walk(child, visit)
  }
}

function textsOf(tree) {
  const texts = []
  walk(tree, (item) => {
    if (item.text !== undefined) texts.push(item.text)
  })
  return texts
}

function elementsOf(tree) {
  const elements = []
  walk(tree, (item) => {
    if (item.element !== undefined) elements.push(item.element)
  })
  return elements
}

function findElement(tree, predicate) {
  for (const element of elementsOf(tree)) {
    if (predicate(element)) return element
  }
  return null
}

const isSelect = (element) => element.type === 'select' && element.props.id === 'tcg-max-retries'
const isDelayInput = (element) => element.type === 'input' && element.props.id === 'tcg-delay'
const isModeSelect = (element) => element.type === 'select' && element.props.id === 'tcg-refresh-mode'
const isRefreshButton = (element) => element.type === 'button' && element.props.className === 'tcg-action'
const isLegacyDelayInput = (element) =>
  element.type === 'input' && typeof element.props.id === 'string' && element.props.id.startsWith('tcg-delay-')
const isCountValue = (element) => element.type === 'span' && element.props.className === 'tcg-count-value'

function countValue(tree) {
  const element = findElement(tree, isCountValue)
  return element === null ? null : element.children?.[0]
}

/** A pushable async-iterable stand-in for the Remote stream handle. */
function makeWatchHandle() {
  const state = { queue: [], pending: [], closed: false, returnCalled: false }
  const handle = {
    get returnCalled() {
      return state.returnCalled
    },
    push(value) {
      if (state.closed) throw new Error('watch handle already disposed')
      const item = { value, done: false }
      if (state.pending.length > 0) state.pending.shift()(item)
      else state.queue.push(item)
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (state.queue.length > 0) return Promise.resolve(state.queue.shift())
          if (state.closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => state.pending.push(resolve))
        },
        return() {
          state.returnCalled = true
          state.closed = true
          for (const resolve of state.pending.splice(0)) resolve({ value: undefined, done: true })
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
  return handle
}

/** A watch handle whose iteration always fails, for reconnect testing. */
function makeFailingWatch() {
  return {
    [Symbol.asyncIterator]() {
      return {
        next() {
          return Promise.reject(new Error('carrier down'))
        },
        return() {
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
}

/**
 * Minimal hook runner: Panel is a plain function component, so useState slots
 * persist across renders by call order and setState marks the tree dirty. With
 * `runEffects` the harness also executes useEffect bodies with real dependency
 * tracking, subscribes stores, and drains async continuations — enough to
 * exercise the stats refresh, the watch subscription, and mode switches.
 */
function createHarness(getPanel, props, { runEffects = false } = {}) {
  const slots = []
  const effectSlots = []
  let slotIndex = 0
  let effectIndex = 0
  let dirty = true
  let tree = null
  const reactMock = {
    createElement(type, propsArg, ...children) {
      return { type, props: propsArg ?? {}, children }
    },
    useEffect(fn, deps) {
      if (!runEffects) return
      const index = effectIndex
      effectIndex += 1
      if (effectSlots[index] === undefined) effectSlots[index] = { cleanup: null, deps: undefined, pending: null }
      effectSlots[index].pending = { fn, deps }
    },
    useRef(initial) {
      return { current: initial ?? null }
    },
    useState(initial) {
      const index = slotIndex
      slotIndex += 1
      if (slots[index] === undefined) slots[index] = typeof initial === 'function' ? initial() : initial
      return [
        slots[index],
        (value) => {
          slots[index] = typeof value === 'function' ? value(slots[index]) : value
          dirty = true
        },
      ]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      if (runEffects && typeof subscribe === 'function') {
        subscribe(() => {
          dirty = true
        })
      }
      return getSnapshot()
    },
  }
  function renderOnce() {
    slotIndex = 0
    effectIndex = 0
    tree = getPanel()(props)
  }
  function runEffectsOnce() {
    for (const slot of effectSlots) {
      const pending = slot.pending
      slot.pending = null
      if (!pending) continue
      const previous = slot.deps
      const deps = pending.deps
      const changed = previous === undefined
        || deps === undefined
        || deps.length !== previous.length
        || deps.some((value, index) => !Object.is(value, previous[index]))
      if (!changed) continue
      if (typeof slot.cleanup === 'function') slot.cleanup()
      const result = pending.fn() // run the effect body exactly once
      slot.cleanup = typeof result === 'function' ? result : null
      slot.deps = deps
    }
  }
  async function settle() {
    for (let round = 0; round < 40; round += 1) {
      if (dirty) {
        dirty = false
        renderOnce()
        if (runEffects) runEffectsOnce()
      }
      // A macrotask yield drains every pending microtask (save continuations,
      // stats reads, watch loop steps).
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty) break
    }
    if (dirty) throw new Error('harness did not settle')
    return tree
  }
  async function fire(element, propName, ...args) {
    assert.ok(element, `element with ${propName} handler must exist`)
    element.props[propName](...args)
    return settle()
  }
  function disposeEffects() {
    for (const slot of effectSlots) {
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = null
    }
  }
  return { reactMock, settle, fire, disposeEffects, get tree() { return tree } }
}

async function mountPanel({ formSnapshot = DEFAULT_SNAPSHOT, form, remote, runEffects = false, storageSeed, storage } = {}) {
  const context = makeContext({ formSnapshot, form, remote })
  let Panel = null
  const harness = createHarness(
    () => Panel,
    { subject: { kind: 'bundle', pkg: { name: PACKAGE } } },
    { runEffects },
  )
  const { module, timers, storage: sessionStorage } = await loadClient(harness.reactMock, { storageSeed, storage })
  module.apply(context.ctx)
  Panel = context.records.registrations[0].component
  await harness.settle()
  return { ...context, harness, timers, storage: sessionStorage, tree: harness.tree }
}

test('client module registers slot, locale dictionaries, and the row configuration form', async () => {
  const { module, requested } = await loadClient()
  assert.deepEqual(requested, ['react'], 'the client may require only React from the module table')
  assert.deepEqual([...module.inject], ['slots', 'locale', 'configForms', 'remote'])

  const { ctx, records } = makeContext()
  module.apply(ctx)

  assert.equal(records.formIds.includes(ROW_ID), true, 'the row configuration form must be addressed by the row id')
  assert.equal(records.locales.length, 1)
  assert.equal(records.locales[0].ns, PACKAGE)
  assert.deepEqual(Object.keys(records.locales[0].dicts).sort(), ['en', 'zh'])
  const zhKeys = Object.keys(records.locales[0].dicts.zh).sort()
  const enKeys = Object.keys(records.locales[0].dicts.en).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh and en dictionaries must have identical key sets')
  assert.equal(records.locales[0].dicts.zh.count_label, '共计拦截次数：')
  assert.equal(records.locales[0].dicts.en.count_label, 'Total blocked batches: ')
  assert.equal(records.locales[0].dicts.zh.delay_label, '重试延迟（毫秒）')
  assert.equal(records.locales[0].dicts.zh.delay_label_1, undefined, 'the per-retry delay labels are gone')
  assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(records.locales[0].dicts.en)), false, 'the English dictionary must stay Chinese-free')

  assert.deepEqual(records.injections, ['plugins.detail.section'])
  assert.equal(records.registrations.length, 1)
  const registration = records.registrations[0]
  assert.equal(registration.def.name, 'plugins.detail.section')
  assert.equal(registration.def.id, `${PACKAGE}.stats`)
  assert.equal(registration.def.order, 50)
  assert.equal(registration.def.locale, PACKAGE)
  assert.equal(typeof registration.component, 'function')

  // Cleanup callbacks returned through ctx.effect must be callable.
  for (const effect of records.effects) {
    if (typeof effect.cleanup === 'function') effect.cleanup()
  }
})

test('the plugin page section renders the requested count label and retry settings only for this bundle', async () => {
  const { module } = await loadClient()
  const { ctx, records } = makeContext()
  module.apply(ctx)
  const Panel = records.registrations[0].component

  assert.equal(Panel({ subject: { kind: 'bundle', pkg: { name: 'some-other-plugin' } } }), null)

  const ownTree = Panel({ subject: { kind: 'bundle', pkg: { name: PACKAGE } } })
  const texts = textsOf(ownTree)
  assert.equal(texts.includes('共计拦截次数：'), true, 'count label must be visible on the plugin page')
  assert.equal(texts.includes('重试设置'), true)
  assert.equal(texts.includes('重试次数'), true)
  assert.equal(texts.includes('重试延迟（毫秒）'), true)
  assert.equal(texts.includes('保存'), true)
  assert.equal(texts.includes('重置'), true)
  assert.equal(texts.some((text) => text.includes('500–10000')), true, 'the delay hint names the accepted range')
  assert.equal(texts.some((text) => text.includes('每个会话、Agent、回合、步骤独立计数')), true, 'the retry hint keeps the counting semantics')
  assert.equal(texts.includes('第 2 次重试延迟（毫秒）'), false, 'the second per-retry delay field is gone')

  const elements = elementsOf(ownTree)
  const select = elements.find((element) => element.type === 'select' && element.props.id === 'tcg-max-retries')
  assert.ok(select, 'the retry count select must be rendered')
  const options = (select.children ?? []).flat()
  assert.deepEqual(
    options.map((option) => option.props.value),
    ['0', '1', '2', '3', '4', '5'],
    'the retry count select offers exactly 0 through 5',
  )
  assert.deepEqual(options[0].children, ['0（拦截后不自动重试）'])
  const delayInputs = elements.filter((element) => element.type === 'input' && element.props.id === 'tcg-delay')
  assert.equal(delayInputs.length, 1, 'one unified delay input is rendered')
  assert.equal(delayInputs[0].props.value, '500', 'the legacy retryDelaysMs array contributes its first value')
  assert.equal(delayInputs[0].props.min, 500)
  assert.equal(delayInputs[0].props.max, 10000)
  assert.equal(
    elements.some((element) => isLegacyDelayInput(element) && element.props.id !== 'tcg-delay'),
    false,
    'no per-retry delay inputs remain',
  )
})

test('the section stays renderable with the unavailable count and with a missing configuration form', async () => {
  const { module } = await loadClient()
  const { ctx, records } = makeContext({
    form: { ...makeForm({ status: 'unavailable', value: undefined, writable: false }) },
  })
  module.apply(ctx)
  const Panel = records.registrations[0].component
  const tree = Panel({ subject: { kind: 'bundle', pkg: { name: PACKAGE } } })
  const texts = textsOf(tree)
  assert.equal(texts.includes('共计拦截次数：'), true)
  assert.equal(texts.includes('暂无法读取'), true, 'without a mounted Remote the count degrades to a readable message')
  assert.equal(texts.includes('重试设置'), false, 'settings are hidden while the configuration form is unavailable')
})

test('the unified delay prefers retryDelayMs and falls back safely to the legacy array first value', async () => {
  // New single value wins over the legacy array.
  const priority = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 3, retryDelayMs: 800, retryDelaysMs: [700, 1500] }, writable: true },
  })
  assert.equal(findElement(priority.tree, isSelect).props.value, '3')
  assert.equal(findElement(priority.tree, isDelayInput).props.value, '800')

  // Out-of-range values are clamped into the accepted bounds.
  const clampedHigh = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 1, retryDelaysMs: [60000] }, writable: true },
  })
  assert.equal(findElement(clampedHigh.tree, isDelayInput).props.value, '10000')

  const clampedLow = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 1, retryDelaysMs: [100] }, writable: true },
  })
  assert.equal(findElement(clampedLow.tree, isDelayInput).props.value, '500')

  // Legacy fractional entries round like the Host engine does.
  const rounded = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 1, retryDelaysMs: [700.5] }, writable: true },
  })
  assert.equal(findElement(rounded.tree, isDelayInput).props.value, '701')

  // Unusable single value and missing legacy array fall back to the default.
  const fallback = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 4, retryDelayMs: 250.5, retryDelaysMs: [700] }, writable: true },
  })
  assert.equal(findElement(fallback.tree, isDelayInput).props.value, '700')

  const defaults = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2 }, writable: true },
  })
  assert.equal(findElement(defaults.tree, isSelect).props.value, '2')
  assert.equal(findElement(defaults.tree, isDelayInput).props.value, '1000', 'the unified delay defaults to 1000 ms')

  // Out-of-range retry counts clamp to the nearest bound, never to a broken state.
  const excessRetries = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 9, retryDelayMs: 500 }, writable: true },
  })
  assert.equal(findElement(excessRetries.tree, isSelect).props.value, '5')
})

test('a retry count of 0 hides the delay input and saving writes only maxRetries', async () => {
  const { form, harness, tree } = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, retryDelayMs: 800 }, writable: true },
  })
  assert.equal(findElement(tree, isDelayInput) !== null, true, 'the delay input exists while retries are allowed')

  const select = findElement(harness.tree, isSelect)
  await harness.fire(select, 'onChange', { target: { value: '0' } })
  assert.equal(findElement(harness.tree, isSelect).props.value, '0')
  assert.equal(findElement(harness.tree, isDelayInput), null, 'no delay input is required when retries are 0')

  const save = findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save')
  assert.equal(save.props.disabled, false, 'saving 0 retries must be possible without touching a delay')
  await harness.fire(save, 'onClick')
  assert.deepEqual(form.calls, [['maxRetries', 0]], 'saving 0 retries writes only maxRetries')

  const texts = textsOf(harness.tree)
  assert.equal(texts.some((text) => text.startsWith('已保存')), true, 'the saved confirmation stays visible')
})

test('saving edited retry count and edited delay writes both fields', async () => {
  const { form, harness } = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: true },
  })

  await harness.fire(findElement(harness.tree, isDelayInput), 'onChange', { target: { value: '800' } })
  await harness.fire(findElement(harness.tree, isSelect), 'onChange', { target: { value: '3' } })
  assert.equal(findElement(harness.tree, isSelect).props.value, '3')

  const save = findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save')
  await harness.fire(save, 'onClick')
  assert.deepEqual(form.calls, [['maxRetries', 3], ['retryDelayMs', 800]])

  // After a successful save the draft is dropped, so the inputs follow the Host
  // snapshot again; the real controller refreshes its snapshot after form.set,
  // while this static mock keeps serving the pre-save value.
  assert.equal(findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save').props.disabled, true)
  assert.equal(findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-reset').props.disabled, true)
  assert.equal(findElement(harness.tree, isDelayInput).props.value, '500', 'the draft is dropped after save')
  assert.equal(textsOf(harness.tree).some((text) => text.startsWith('已保存')), true)
})

test('a legacy-only projected row shows its real delay and saves only the fields the user edited', async () => {
  const legacySnapshot = {
    status: 'ready',
    value: { maxRetries: 2, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock' },
    writable: true,
  }

  // The form projection has no retryDelayMs for this row; the displayed delay
  // must be the legacy first entry that the engine actually waits.
  const display = await mountPanel({ formSnapshot: legacySnapshot })
  assert.equal(findElement(display.tree, isDelayInput).props.value, '2000')
  assert.equal(findElement(display.tree, isSelect).props.value, '2')
  assert.equal(findElement(display.tree, isModeSelect).props.value, 'eachBlock')

  // Changing only the retry count must not write retryDelayMs.
  const retriesOnly = await mountPanel({ formSnapshot: legacySnapshot })
  await retriesOnly.harness.fire(findElement(retriesOnly.harness.tree, isSelect), 'onChange', { target: { value: '1' } })
  await retriesOnly.harness.fire(
    findElement(retriesOnly.harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save'),
    'onClick',
  )
  assert.deepEqual(retriesOnly.form.calls, [['maxRetries', 1]], 'an untouched legacy delay is never overwritten')

  // Changing only the delay writes only the explicit single value.
  const delayOnly = await mountPanel({ formSnapshot: legacySnapshot })
  await delayOnly.harness.fire(findElement(delayOnly.harness.tree, isDelayInput), 'onChange', { target: { value: '800' } })
  await delayOnly.harness.fire(
    findElement(delayOnly.harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save'),
    'onClick',
  )
  assert.deepEqual(delayOnly.form.calls, [['retryDelayMs', 800]], 'an explicitly edited delay is written alone')

  // Changing only the refresh mode writes only statsRefresh and leaves the
  // legacy delay displayed and untouched.
  const refreshOnly = await mountPanel({ formSnapshot: legacySnapshot })
  await refreshOnly.harness.fire(findElement(refreshOnly.harness.tree, isModeSelect), 'onChange', { target: { value: 'every5m' } })
  assert.deepEqual(refreshOnly.form.calls, [['statsRefresh', 'every5m']])
  assert.equal(findElement(refreshOnly.harness.tree, isDelayInput).props.value, '2000')

  // An explicit single value wins over the legacy array, including an
  // explicit 1000 that equals the default; without either, 1000 is the default.
  const explicit = await mountPanel({
    formSnapshot: {
      status: 'ready',
      value: { maxRetries: 2, retryDelayMs: 1000, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock' },
      writable: true,
    },
  })
  assert.equal(findElement(explicit.tree, isDelayInput).props.value, '1000')
  const cleared = await mountPanel({
    formSnapshot: {
      status: 'ready',
      value: { maxRetries: 2, retryDelayMs: null, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock' },
      writable: true,
    },
  })
  assert.equal(findElement(cleared.tree, isDelayInput).props.value, '2000', 'a cleared null single value falls back to the legacy entry')
  const defaults = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'eachBlock' }, writable: true },
  })
  assert.equal(findElement(defaults.tree, isDelayInput).props.value, '1000', 'the fallback default stays 1000 ms')
})

test('a touched invalid delay blocks the whole save even when the retry count is also edited', async () => {
  const { form, harness } = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: true },
  })
  await harness.fire(findElement(harness.tree, isDelayInput), 'onChange', { target: { value: '200' } })
  await harness.fire(findElement(harness.tree, isSelect), 'onChange', { target: { value: '3' } })
  const save = findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save')
  await harness.fire(save, 'onClick')
  assert.deepEqual(form.calls, [], 'neither field may be written while the touched delay is invalid')
  assert.equal(textsOf(harness.tree).includes('请输入有效整数'), true)
})

test('an out-of-range or non-integer delay blocks saving with the invalid-number note', async () => {
  for (const bad of ['200', '20000', '12.5']) {
    const { form, harness } = await mountPanel({
      formSnapshot: { status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: true },
    })
    await harness.fire(findElement(harness.tree, isDelayInput), 'onChange', { target: { value: bad } })
    const save = findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save')
    assert.equal(save.props.disabled, false, 'the save button stays enabled so the note can appear')
    await harness.fire(save, 'onClick')
    assert.deepEqual(form.calls, [], `saving must not write the invalid delay ${bad}`)
    assert.equal(textsOf(harness.tree).includes('请输入有效整数'), true, `the invalid delay ${bad} shows the validation note`)
    assert.equal(findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-reset').props.disabled, false)
  }
})

test('reset discards unsaved edits without writing anything', async () => {
  const { form, harness } = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: true },
  })

  await harness.fire(findElement(harness.tree, isDelayInput), 'onChange', { target: { value: '9000' } })
  await harness.fire(findElement(harness.tree, isSelect), 'onChange', { target: { value: '5' } })
  const reset = findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-reset')
  assert.equal(reset.props.disabled, false)
  await harness.fire(reset, 'onClick')

  assert.deepEqual(form.calls, [], 'reset never writes configuration')
  assert.equal(findElement(harness.tree, isSelect).props.value, '2')
  assert.equal(findElement(harness.tree, isDelayInput).props.value, '500')
  assert.equal(findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save').props.disabled, true)
})

test('a rejected write surfaces the rejection note and keeps the draft editable', async () => {
  const { harness } = await mountPanel({
    form: makeForm({ status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: true }, { setResult: false }),
  })

  await harness.fire(findElement(harness.tree, isDelayInput), 'onChange', { target: { value: '800' } })
  const save = findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save')
  await harness.fire(save, 'onClick')

  assert.equal(textsOf(harness.tree).includes('Host 拒绝了这次写入：配置可能被更高层级覆盖，或值超出允许范围。'), true)
  assert.equal(findElement(harness.tree, isDelayInput).props.value, '800', 'the draft survives a rejected write')
  assert.equal(findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-reset').props.disabled, false)
})

test('a non-writable row shows the unwritable hint and disables editing', async () => {
  const { harness, tree } = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: false },
  })
  assert.equal(findElement(tree, isSelect).props.disabled, true)
  assert.equal(findElement(tree, isDelayInput).props.disabled, true)
  assert.equal(findElement(harness.tree, (element) => element.type === 'button' && element.props.className === 'tcg-save').props.disabled, true)
  assert.equal(textsOf(tree).includes('Host 当前不接受该行的写入。'), true)
})

test('the count card offers the three refresh modes with eachBlock as the default', async () => {
  const { harness, records } = await mountPanel()
  const modeSelect = findElement(harness.tree, isModeSelect)
  assert.ok(modeSelect, 'the refresh-mode select must be rendered')
  const options = (modeSelect.children ?? []).flat()
  assert.deepEqual(
    options.map((option) => option.props.value),
    ['eachBlock', 'every5m', 'off'],
    'exactly the three documented refresh modes are offered',
  )
  assert.deepEqual(options[0].children, ['每次拦截即刷新'])
  assert.deepEqual(options[2].children, ['关闭自动刷新'])
  assert.equal(records.locales[0].dicts.en.refresh_opt_eachBlock, 'Every block', 'English option matches without a default suffix')
  assert.equal(records.locales[0].dicts.zh.refresh_opt_eachBlock, '每次拦截即刷新')
  assert.equal(modeSelect.props.value, 'eachBlock', 'every-actual-block refresh is the default')
  assert.equal(textsOf(harness.tree).some((text) => text.includes('每 5 分钟')), true, 'the hint explains the timed option')
  assert.equal(textsOf(harness.tree).some((text) => text.includes('后台计数照常进行')), true, 'the hint explains that counting continues when off')
})

test('the refresh-mode select is 1.5x wider than other inputs and stays responsive', async () => {
  const { harness } = await mountPanel()
  const modeSelect = findElement(harness.tree, isModeSelect)
  assert.equal(modeSelect.props.className, 'tcg-input tcg-mode-select', 'the mode select carries the wider-width class')
  assert.equal(findElement(harness.tree, isSelect).props.className, 'tcg-input', 'the retry count select keeps the base width')
  assert.equal(findElement(harness.tree, isDelayInput).props.className, 'tcg-input', 'the delay input keeps the base width')
  const source = await readFile(path.join(root, 'client.js'), 'utf8')
  assert.equal(source.includes('.tcg-mode-select{width:225px;max-width:100%;}'), true, 'the mode select is 225px (1.5x of 150px) capped by its container')
})

test('the refresh mode follows a valid snapshot value and falls back to local storage otherwise', async () => {
  const fromSnapshot = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'off' }, writable: true },
  })
  assert.equal(findElement(fromSnapshot.tree, isModeSelect).props.value, 'off', 'a persisted plugin-config value wins')

  const fromStorage = await mountPanel({
    formSnapshot: DEFAULT_SNAPSHOT,
    storageSeed: { [STORAGE_KEY]: 'every5m' },
  })
  assert.equal(findElement(fromStorage.tree, isModeSelect).props.value, 'every5m', 'a locally saved choice is honored')

  const invalidSnapshot = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'weekly' }, writable: true },
    storageSeed: { [STORAGE_KEY]: 'off' },
  })
  assert.equal(
    findElement(invalidSnapshot.tree, isModeSelect).props.value,
    'off',
    'an unknown snapshot value falls back to the stored choice, never breaks the select',
  )

  const noChoice = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'sometimes' }, writable: true },
  })
  assert.equal(findElement(noChoice.tree, isModeSelect).props.value, 'eachBlock', 'an unknown value without storage falls back to the default')
})

test('choosing a refresh mode writes statsRefresh through the configuration form without touching the draft', async () => {
  const { form, harness } = await mountPanel({
    formSnapshot: { status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: true },
  })

  // An unsaved retry draft must survive a refresh-mode change untouched.
  await harness.fire(findElement(harness.tree, isDelayInput), 'onChange', { target: { value: '9000' } })
  await harness.fire(findElement(harness.tree, isModeSelect), 'onChange', { target: { value: 'every5m' } })

  assert.deepEqual(form.calls, [['statsRefresh', 'every5m']], 'the mode applies immediately through form.set')
  assert.equal(findElement(harness.tree, isModeSelect).props.value, 'every5m')
  assert.equal(findElement(harness.tree, isDelayInput).props.value, '9000', 'the retry draft is not clobbered by the mode change')
  assert.equal(findElement(harness.tree, isSelect).props.value, '2', 'the retry count draft is not clobbered either')
  assert.equal(textsOf(harness.tree).includes('此选择已保存在本浏览器（写入插件配置未成功，换浏览器后需重新选择）。'), false, 'no fallback note on a successful write')
})

test('a rejected statsRefresh write degrades to browser-local persistence with a visible note', async () => {
  const { form, harness, storage } = await mountPanel({
    form: makeForm({ status: 'ready', value: { maxRetries: 2, retryDelayMs: 500 }, writable: true }, { setResult: false }),
  })

  await harness.fire(findElement(harness.tree, isModeSelect), 'onChange', { target: { value: 'off' } })

  assert.deepEqual(form.calls, [['statsRefresh', 'off']], 'the write was attempted exactly once')
  assert.equal(storage.getItem(STORAGE_KEY), 'off', 'the choice is persisted in this browser')
  assert.equal(findElement(harness.tree, isModeSelect).props.value, 'off')
  assert.equal(
    textsOf(harness.tree).includes('此选择已保存在本浏览器（写入插件配置未成功，换浏览器后需重新选择）。'),
    true,
    'the degradation note is visible',
  )
})

test('a failed statsRefresh save keeps its browser fallback across a remount despite the schema default', async () => {
  // The real projection always contains statsRefresh: 'eachBlock' (schema
  // default), even though the failed write left the raw row unchanged.
  const first = await mountPanel({
    formSnapshot: REAL_SHAPE_SNAPSHOT,
    form: makeForm(REAL_SHAPE_SNAPSHOT, { setResult: false }),
  })
  await first.harness.fire(findElement(first.harness.tree, isModeSelect), 'onChange', { target: { value: 'off' } })

  assert.deepEqual(first.form.calls, [['statsRefresh', 'off']])
  assert.equal(first.storage.getItem(STORAGE_KEY), 'off', 'the failed choice is stored locally')
  assert.equal(first.storage.getItem(OBSERVED_KEY), 'eachBlock', 'the projected value at write time is remembered')
  assert.equal(findElement(first.harness.tree, isModeSelect).props.value, 'off')

  // A remount starts with a fresh component (no modeOverride) but the same
  // localStorage and the same schema-projected snapshot. The default must not
  // mask the local fallback.
  const second = await mountPanel({
    formSnapshot: REAL_SHAPE_SNAPSHOT,
    storage: first.storage,
  })
  assert.equal(findElement(second.harness.tree, isModeSelect).props.value, 'off', 'the local fallback survives the remount')
  assert.equal(second.form.calls.length, 0, 'a remount does not write configuration by itself')
})

test('a successful statsRefresh write clears the browser fallback so the configuration wins on remount', async () => {
  const storage = makeStorage({ [STORAGE_KEY]: 'off', [OBSERVED_KEY]: 'eachBlock' })
  const form = makeForm(REAL_SHAPE_SNAPSHOT, { setResult: true })
  const first = await mountPanel({ formSnapshot: REAL_SHAPE_SNAPSHOT, form, storage })

  await first.harness.fire(findElement(first.harness.tree, isModeSelect), 'onChange', { target: { value: 'every5m' } })
  assert.deepEqual(form.calls, [['statsRefresh', 'every5m']])
  assert.equal(storage.getItem(STORAGE_KEY), null, 'a successful write clears the fallback mode')
  assert.equal(storage.getItem(OBSERVED_KEY), null, 'a successful write clears the observed marker')
  assert.equal(
    textsOf(first.harness.tree).includes('此选择已保存在本浏览器（写入插件配置未成功，换浏览器后需重新选择）。'),
    false,
    'no degradation note on a successful write',
  )

  const configured = {
    status: 'ready',
    value: { maxRetries: 2, statsRefresh: 'every5m' },
    writable: true,
  }
  const second = await mountPanel({ formSnapshot: configured, storage })
  assert.equal(findElement(second.harness.tree, isModeSelect).props.value, 'every5m', 'the configured value is followed')
})

test('a changed projected mode outranks a stale browser fallback', async () => {
  const storage = makeStorage({ [STORAGE_KEY]: 'off', [OBSERVED_KEY]: 'eachBlock' })
  const configured = {
    status: 'ready',
    value: { maxRetries: 2, statsRefresh: 'every5m' }, // written successfully, possibly in another browser
    writable: true,
  }
  const panel = await mountPanel({ formSnapshot: configured, storage })

  assert.equal(findElement(panel.harness.tree, isModeSelect).props.value, 'every5m', 'the newer configuration wins')
  assert.equal(storage.getItem(STORAGE_KEY), null, 'the stale fallback is retired from storage')
  assert.equal(storage.getItem(OBSERVED_KEY), null, 'the stale observed marker is retired too')
  assert.equal(
    textsOf(panel.harness.tree).includes('此选择已保存在本浏览器（写入插件配置未成功，换浏览器后需重新选择）。'),
    false,
    'a stale fallback never shows a degradation note',
  )
  assert.equal(panel.form.calls.length, 0, 'resolving the conflict writes nothing')
})

test('a retired browser fallback never revives when the host projection returns to its old value', async () => {
  const storage = makeStorage({ [STORAGE_KEY]: 'off', [OBSERVED_KEY]: 'eachBlock' })
  const changed = {
    status: 'ready',
    value: { maxRetries: 2, statsRefresh: 'every5m' },
    writable: true,
  }
  const first = await mountPanel({ formSnapshot: changed, storage })
  assert.equal(findElement(first.harness.tree, isModeSelect).props.value, 'every5m')
  assert.equal(storage.getItem(STORAGE_KEY), null, 'the projection change retires the fallback')

  // The projection later returns to the exact value the fallback observed.
  // Without retirement this would resurrect the stale 'off' choice.
  const second = await mountPanel({ formSnapshot: REAL_SHAPE_SNAPSHOT, storage })
  assert.equal(
    findElement(second.harness.tree, isModeSelect).props.value,
    'eachBlock',
    'the retired fallback stays gone even when its observed value returns',
  )
})

test('a legacy unmarked fallback is retired by a non-default projection and stays retired', async () => {
  // Older builds wrote only the plain mode string, with no observed marker.
  const storage = makeStorage({ [STORAGE_KEY]: 'off' })
  const changed = {
    status: 'ready',
    value: { maxRetries: 2, statsRefresh: 'every5m' },
    writable: true,
  }
  const first = await mountPanel({ formSnapshot: changed, storage })
  assert.equal(findElement(first.harness.tree, isModeSelect).props.value, 'every5m')
  assert.equal(storage.getItem(STORAGE_KEY), null, 'the ignored legacy entry is retired')

  const second = await mountPanel({ formSnapshot: REAL_SHAPE_SNAPSHOT, storage })
  assert.equal(findElement(second.harness.tree, isModeSelect).props.value, 'eachBlock', 'the legacy choice cannot revive')
})

test('an unavailable localStorage never masks a valid mode and keeps the page renderable', async () => {
  const panel = await mountPanel({
    formSnapshot: REAL_SHAPE_SNAPSHOT,
    form: makeForm(REAL_SHAPE_SNAPSHOT, { setResult: false }),
    storage: makeBrokenStorage(),
  })
  await panel.harness.fire(findElement(panel.harness.tree, isModeSelect), 'onChange', { target: { value: 'off' } })
  assert.equal(findElement(panel.harness.tree, isModeSelect).props.value, 'off', 'the in-memory choice still applies')
  assert.equal(
    textsOf(panel.harness.tree).includes('插件配置写入未成功，且本浏览器存储不可用；刷新页面后该选择可能丢失。'),
    true,
    'a storage failure is reported honestly instead of claiming a local save',
  )
  assert.equal(
    textsOf(panel.harness.tree).includes('此选择已保存在本浏览器（写入插件配置未成功，换浏览器后需重新选择）。'),
    false,
    'no claim of a browser-local save when storage threw',
  )

  // With no storage to read, a remount simply follows the projected default.
  const remounted = await mountPanel({
    formSnapshot: REAL_SHAPE_SNAPSHOT,
    storage: makeBrokenStorage(),
  })
  assert.equal(findElement(remounted.harness.tree, isModeSelect).props.value, 'eachBlock')
})

test('eachBlock mode reads once, holds exactly one watch stream, and applies every pushed total', async () => {
  const handle = makeWatchHandle()
  const { remote, events } = makeRemote({
    statsImpl: () => Promise.resolve({ ok: true, value: { totalBlocked: 4 } }),
    watchImpl: () => handle,
  })
  const { harness } = await mountPanel({ remote, runEffects: true })

  assert.equal(countValue(harness.tree), '4', 'the first open reads the snapshot')
  assert.equal(events.watchCalls, 1, 'exactly one watch subscription is opened')
  assert.equal(events.mounts.length, 1, 'one mount covers both endpoints')
  const descriptors = events.mounts[0]?.descriptors ?? []
  assert.equal(descriptors.length, 2, 'the mount carries the stats and watch descriptors')
  assert.equal(descriptors[1]?.method, 'watch')
  assert.equal(descriptors[1]?.mode, 'stream', 'the client watch descriptor mirrors the Host stream contract')

  handle.push({ totalBlocked: 5 })
  await harness.settle()
  assert.equal(countValue(harness.tree), '5', 'an actual interception updates the count immediately')

  await harness.settle()
  assert.equal(events.watchCalls, 1, 're-renders never duplicate the subscription')

  handle.push({ ok: true, value: { totalBlocked: 6 } })
  await harness.settle()
  assert.equal(countValue(harness.tree), '6', 'envelope-shaped stream items are tolerated')

  handle.push({ nonsense: true })
  await harness.settle()
  assert.equal(countValue(harness.tree), '6', 'a malformed event is ignored without tearing down the stream')
  assert.equal(handle.returnCalled, false, 'the stream stays connected')

  await harness.disposeEffects()
  await harness.settle()
  assert.equal(handle.returnCalled, true, 'leaving eachBlock mode (or unmounting) disposes the Host stream')
})

test('the descriptors mounted by the real client match the Host typert contract for stats and watch', async () => {
  const { remote, events } = makeRemote()
  await mountPanel({
    remote,
    runEffects: true,
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'off' }, writable: true },
  })
  const descriptors = events.mounts[0]?.descriptors ?? []
  assert.equal(descriptors.length, 2)
  for (const descriptor of descriptors) {
    const host = TYPERT.invocations.find((invocation) => invocation.namespace === descriptor.namespace && invocation.method === descriptor.method)
    assert.ok(host, `Host manifest must declare ${descriptor.namespace}/${descriptor.method}`)
    assert.equal(descriptor.id, host.id)
    assert.equal(descriptor.service, host.service)
    assert.equal(descriptor.namespace, host.namespace)
    assert.equal(descriptor.method, host.method)
    assert.equal(JSON.stringify(descriptor.invocation), JSON.stringify(host.invocation))
    assert.equal(descriptor.mode, host.mode)
    assert.equal(JSON.stringify(descriptor.cancellation), JSON.stringify(host.cancellation))
    assert.equal(descriptor.parameters.length, host.parameters.length)
    for (let index = 0; index < host.parameters.length; index += 1) {
      assert.equal(descriptor.parameters[index].name, host.parameters[index].name)
      assert.equal(descriptor.parameters[index].wire, host.parameters[index].wire)
      assert.equal(descriptor.parameters[index].source, host.parameters[index].source)
      assert.equal(descriptor.parameters[index].codec.mode, host.parameters[index].codec.mode)
      assert.equal(descriptor.parameters[index].codec.typeSymbol, host.parameters[index].codec.typeSymbol)
    }
  }
})

test('a stale stats response can never overwrite a newer watch value', async () => {
  const pending = []
  const handle = makeWatchHandle()
  const { remote, events } = makeRemote({
    statsImpl: () => new Promise((resolve) => pending.push(resolve)),
    watchImpl: () => handle,
  })
  const { harness } = await mountPanel({ remote, runEffects: true })

  assert.equal(pending.length, 1, 'the first-open read is in flight')
  handle.push({ totalBlocked: 5 })
  await harness.settle()
  assert.equal(countValue(harness.tree), '5', 'the watch snapshot wins while the read is in flight')

  pending[0]({ ok: true, value: { totalBlocked: 3 } })
  await harness.settle()
  assert.equal(countValue(harness.tree), '5', 'the older response is discarded')

  // A manual refresh started after the watch update may land the newer value.
  await harness.fire(findElement(harness.tree, isRefreshButton), 'onClick')
  assert.equal(pending.length, 2, 'manual refresh issues a new read')
  pending[1]({ ok: true, value: { totalBlocked: 6 } })
  await harness.settle()
  assert.equal(countValue(harness.tree), '6', 'a fresh response applies normally')
})

test('every5m mode refreshes on the five-minute timer without holding a watch stream', async () => {
  let reads = 0
  const { remote, events } = makeRemote({
    statsImpl: () => {
      reads += 1
      return Promise.resolve({ ok: true, value: { totalBlocked: 6 + reads } })
    },
    watchImpl: () => {
      throw new Error('watch must not be opened in every5m mode')
    },
  })
  const { harness, timers } = await mountPanel({
    remote,
    runEffects: true,
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'every5m' }, writable: true },
  })

  assert.equal(events.watchCalls, 0, 'no watch subscription in every5m mode')
  assert.equal(countValue(harness.tree), '7', 'the first open still reads')
  const intervals = [...timers.record.intervals.values()]
  assert.equal(intervals.length, 1, 'exactly one timer is registered')
  assert.equal(intervals[0].ms, 300000, 'the timer fires every five minutes')

  intervals[0].fn()
  await harness.settle()
  assert.equal(countValue(harness.tree), '8', 'the timed refresh reads a new snapshot')

  await harness.fire(findElement(harness.tree, isModeSelect), 'onChange', { target: { value: 'off' } })
  await harness.settle()
  assert.equal(timers.record.cleared.length, 1, 'switching away clears the timer')
  assert.equal(timers.record.intervals.size, 0, 'no timer stays registered after the mode change')
  assert.equal(events.watchCalls, 0, 'mode changes never open the watch stream from every5m')
})

test('off mode reads once, never subscribes, and manual refresh still works', async () => {
  let reads = 0
  const { remote, events } = makeRemote({
    statsImpl: () => {
      reads += 1
      return Promise.resolve({ ok: true, value: { totalBlocked: reads } })
    },
    watchImpl: () => {
      throw new Error('watch must not be opened in off mode')
    },
  })
  const { harness, timers } = await mountPanel({
    remote,
    runEffects: true,
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'off' }, writable: true },
  })

  assert.equal(events.watchCalls, 0, 'no watch subscription in off mode')
  assert.equal(timers.record.intervals.size, 0, 'no timer in off mode')
  assert.equal(countValue(harness.tree), '1', 'the first open reads even when auto-refresh is off')

  await harness.fire(findElement(harness.tree, isRefreshButton), 'onClick')
  await harness.settle()
  assert.equal(countValue(harness.tree), '2', 'manual refresh works with auto-refresh off')
})

test('switching between modes tears down and rebuilds exactly one live channel', async () => {
  const handles = []
  let reads = 0
  const { remote, events } = makeRemote({
    statsImpl: () => {
      reads += 1
      return Promise.resolve({ ok: true, value: { totalBlocked: reads } })
    },
    watchImpl: () => {
      const handle = makeWatchHandle()
      handles.push(handle)
      return handle
    },
  })
  const { harness } = await mountPanel({ remote, runEffects: true })

  await harness.settle()
  assert.equal(events.watchCalls, 1, 'eachBlock holds one stream')
  const first = handles[0]

  await harness.fire(findElement(harness.tree, isModeSelect), 'onChange', { target: { value: 'every5m' } })
  await harness.settle()
  assert.equal(first.returnCalled, true, 'leaving eachBlock disposes the stream promptly')
  assert.equal(events.watchCalls, 1, 'every5m opens no stream')

  await harness.fire(findElement(harness.tree, isModeSelect), 'onChange', { target: { value: 'eachBlock' } })
  await harness.settle()
  assert.equal(events.watchCalls, 2, 'returning to eachBlock opens exactly one fresh stream')
  assert.equal(handles[1].returnCalled, false, 'the fresh stream stays connected')
})

test('a browser-local fallback drives exactly one channel and tears it down cleanly', async () => {
  const storage = makeStorage({ [STORAGE_KEY]: 'every5m', [OBSERVED_KEY]: 'eachBlock' })
  const handle = makeWatchHandle()
  const { remote, events } = makeRemote({
    statsImpl: () => Promise.resolve({ ok: true, value: { totalBlocked: 3 } }),
    watchImpl: () => handle,
  })
  const panel = await mountPanel({
    formSnapshot: REAL_SHAPE_SNAPSHOT,
    form: makeForm(REAL_SHAPE_SNAPSHOT, { setResult: true }),
    storage,
    remote,
    runEffects: true,
  })

  // The fallback (not the schema default) decides which channel is live.
  assert.equal(findElement(panel.harness.tree, isModeSelect).props.value, 'every5m')
  assert.equal(events.watchCalls, 0, 'the timer mode opens no watch stream')
  assert.equal(panel.timers.record.intervals.size, 1, 'the fallback mode registers its timer')

  await panel.harness.fire(findElement(panel.harness.tree, isModeSelect), 'onChange', { target: { value: 'eachBlock' } })
  await panel.harness.settle()
  assert.equal(events.watchCalls, 1, 'switching to eachBlock opens exactly one stream')
  assert.equal(panel.timers.record.intervals.size, 0, 'the previous timer is cleared')
  assert.equal(handle.returnCalled, false, 'the fresh stream stays connected')

  await panel.harness.disposeEffects()
  await panel.harness.settle()
  assert.equal(handle.returnCalled, true, 'unmount disposes the Host stream')
})

test('a broken watch stream retries twice with reconnect reads, then stops with a visible note', async () => {
  let reads = 0
  const { remote, events } = makeRemote({
    statsImpl: () => {
      reads += 1
      return Promise.resolve({ ok: true, value: { totalBlocked: reads } })
    },
    watchImpl: () => makeFailingWatch(),
  })
  const { harness } = await mountPanel({ remote, runEffects: true })

  await harness.settle()
  assert.equal(events.watchCalls, 3, 'the initial connection plus at most two retries')
  assert.equal(events.watchCalls, 3, 'no further attempts after the retry budget is spent')
  await harness.settle()
  assert.equal(events.watchCalls, 3, 'the loop stays stopped after giving up')
  assert.equal(reads >= 2, true, 'each reconnect re-reads the snapshot')
  const watchErrorText = textsOf(harness.tree).find((text) => text.includes('实时刷新已断开且重连失败'))
  assert.ok(watchErrorText, 'the give-up note is visible')
  assert.equal(watchErrorText.includes('carrier down'), true, 'the underlying stream failure stays visible')
  assert.equal(textsOf(harness.tree).some((text) => text.includes('计数仍在后台累计')), false, 'a dead Remote path must not claim counting still works')
  assert.equal(
    textsOf(harness.tree).some((text) => text.includes('重启 DSH')),
    true,
    'the note points to a DSH restart after an update',
  )
  assert.equal(countValue(harness.tree) !== null, true, 'the last known count stays displayed')
})

test('after the watch stream gives up, manual refresh still updates the count', async () => {
  let reads = 0
  const { remote, events } = makeRemote({
    statsImpl: () => {
      reads += 1
      return Promise.resolve({ ok: true, value: { totalBlocked: 20 + reads } })
    },
    watchImpl: () => makeFailingWatch(),
  })
  const { harness } = await mountPanel({ remote, runEffects: true })
  await harness.settle()
  const before = countValue(harness.tree)
  assert.equal(textsOf(harness.tree).some((text) => text.includes('carrier down')), true, 'the watch failure is visible before the manual read')

  const refresh = findElement(harness.tree, isRefreshButton)
  assert.equal(refresh.props.disabled, false, 'the manual button stays enabled after the watch failed')
  await harness.fire(refresh, 'onClick')
  await harness.settle()

  assert.equal(events.statsCalls >= 2, true, 'manual refresh issues a fresh read')
  const after = countValue(harness.tree)
  assert.notEqual(after, before, 'the manual read updates the displayed count')
  assert.equal(after !== null, true, 'the count stays a readable value')
  assert.equal(
    textsOf(harness.tree).some((text) => text.includes('实时刷新已断开且重连失败（carrier down）')),
    true,
    'a successful manual read must not hide that the live channel is still down',
  )
})

test('an HTTP 404 stats failure keeps the raw remote error and adds the restart hint', async () => {
  const { remote } = makeRemote({
    statsImpl: () => Promise.resolve({ ok: false, error: { code: 'gateway/internal', message: 'client api: toolCallGuard/stats failed: transport failure for /api/toolCallGuard/stats: HTTP 404' } }),
  })
  const { harness } = await mountPanel({
    remote,
    runEffects: true,
    formSnapshot: { status: 'ready', value: { maxRetries: 2, statsRefresh: 'off' }, writable: true },
  })
  await harness.settle()
  const texts = textsOf(harness.tree)
  assert.equal(texts.some((text) => text.includes('HTTP 404') && text.includes('/api/toolCallGuard/stats')), true, 'the raw transport error stays visible')
  assert.equal(texts.some((text) => text.includes('计数仍在后台累计')), false, 'a missing endpoint must not be described as still counting')
  assert.equal(texts.some((text) => text.includes('重启 DSH')), true, 'the restart hint is shown for an unregistered endpoint')
  assert.equal(countValue(harness.tree), null, 'no count is invented from a failed read')
})
