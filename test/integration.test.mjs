import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  LlmAdapter,
  LlmError,
  LlmRuntime,
  createUserMessage,
  isAgentLoopRequest,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { SessionDataService, ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { carrierKeyOf, createScope } from '@deepseek-ai/dsh-scope'
import * as Guard from '../index.js'
import { installGuard } from '../src/engine.js'
import { normalizeConfig } from '../src/policy.js'
import TYPERT from '../typert.host.js'
import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'
import { typertEndpoint } from '@deepseek-ai/dsh-typert-registry'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as ClientTypertRegistry from '@deepseek-ai/dsh-typert-registry/client'
import * as ClientGateway from '@deepseek-ai/dsh-api-gateway/client'

const EMPTY = 'EMPTY_TOOL_CALL'

// Every test mount resolves its count file from DSH_HOME. Point it at an
// owned temporary directory so tests never touch the real profile or ~/.dsh.
const originalDshHome = process.env.DSH_HOME
const testTmpRoot = process.env.TOOL_CALL_GUARD_TEST_TMP || os.tmpdir()
const testDshHome = mkdtempSync(path.join(testTmpRoot, 'tool-call-guard-'))
process.env.DSH_HOME = testDshHome
const statsFilePath = path.join(testDshHome, 'state', 'tool-call-guard', 'blocked-count.json')

test.after(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  rmSync(testDshHome, { recursive: true, force: true })
})

function readStoredCount() {
  if (!existsSync(statsFilePath)) return 0
  return JSON.parse(readFileSync(statsFilePath, 'utf8')).totalBlocked
}

async function waitForCount(expected, timeoutMs = 3000) {
  const started = Date.now()
  while (readStoredCount() !== expected) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`blocked count did not reach ${expected}; stored ${readStoredCount()}`)
    }
    await sleep(5)
  }
  return expected
}

function unwrap(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function mountGuard(config = {}, beforeMount) {
  const ctx = new Context()
  beforeMount?.(ctx)
  const fiber = ctx.plugin(Guard, config)
  await fiber
  return { ctx, fiber }
}

async function disposeContext(ctx, fiber) {
  try {
    await fiber?.dispose?.()
  } finally {
    await ctx.fiber.dispose()
  }
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** The browser client's descriptors, kept here so the transport test can mount them through the real DSH Client gateway. */
function guardRemoteDescriptors(pkg) {
  const argsCodec = {
    mode: 'strict',
    typeSymbol: pkg + '/typert#EndpointArgs',
    create: () => ({
      parse(value) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('endpoint args must be a plain object')
        return value
      },
    }),
  }
  return [
    {
      id: pkg + '#toolCallGuard/stats',
      service: 'toolCallGuard',
      namespace: 'toolCallGuard',
      method: 'stats',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'args', wire: 'args', source: 'json', codec: argsCodec }],
      result: { mode: 'src-json' },
    },
    {
      id: pkg + '#toolCallGuard/watch',
      service: 'toolCallGuard',
      namespace: 'toolCallGuard',
      method: 'watch',
      mode: 'stream',
      invocation: { kind: 'direct' },
      cancellation: { parameter: 'signal' },
      parameters: [{ name: 'args', wire: 'args', source: 'json', codec: argsCodec }],
      result: { mode: 'src-json' },
    },
  ]
}

/**
 * Loopback fixture for the real Client HTTP RPC and WebSocket mux carriers:
 * a Host WebServer + Connection + Gateway and a separate Client Cordis tree.
 * No real profile, cookie, or port is used; the fake authentication provider
 * only accepts this fixture's explicit guard-test marker.
 */
async function mountRealtimeGuardFixture({ registerTypert = true } = {}) {
  const ctx = new Context()
  const clientCtx = new Context()
  let guardFiber
  try {
    await ctx.plugin(TypertRegistry)
    if (registerTypert) ctx.typert.register(TYPERT)
    ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(HostConnection, {})
    await ctx.plugin(TypertGateway)
    guardFiber = ctx.plugin(Guard, { maxRetries: 0, retryDelayMs: 500 })
    await guardFiber

    const peer = ctx.get('connection').browserPeer
    ctx.get('connection.authentication').register({
      authenticate(req) {
        const headers = req.headers
        let cookie = ''
        if (headers instanceof Headers) cookie = headers.get('cookie') ?? ''
        else {
          const value = headers.cookie
          cookie = Array.isArray(value) ? value.join('; ') : value ?? ''
        }
        if (cookie.includes('guard-test=ok') || String(req.url ?? '').includes('guard-test=ok')) return peer
        return undefined
      },
    })
    const origin = ctx.get('webServer').getOrigin()

    await clientCtx.plugin(ClientTypertRegistry)
    installConnection(clientCtx, {
      interactions: 'none',
      location: { hostname: '127.0.0.1' },
      transport: {
        streamBaseUrl: origin,
        fetch: (input, init) => {
          const url = new URL(input, origin)
          const headers = new Headers(init?.headers)
          headers.set('cookie', 'guard-test=ok')
          return fetch(url, { ...init, headers })
        },
        createWebSocket: (url) => {
          const target = new URL(url)
          target.searchParams.set('guard-test', 'ok')
          return new WebSocket(target.href)
        },
      },
    })
    await clientCtx.plugin(ClientGateway)
    const remote = clientCtx.get('remote')
    await remote.$mount({ package: TYPERT.package, descriptors: guardRemoteDescriptors(TYPERT.package) })
    const ns = clientCtx.get('remote.toolCallGuard')
    assert.equal(typeof ns?.stats, 'function', 'the real Client gateway must install the stats namespace method')
    assert.equal(typeof ns?.watch, 'function', 'the real Client gateway must install the watch stream method')
    return { ctx, clientCtx, guardFiber, ns, origin }
  } catch (error) {
    try { await clientCtx.fiber.dispose() } catch {}
    try { await guardFiber?.dispose() } catch {}
    try { await ctx.fiber.dispose() } catch {}
    throw error
  }
}

async function disposeRealtimeGuardFixture(fixture) {
  try {
    await fixture.clientCtx.fiber.dispose()
  } finally {
    try {
      await fixture.guardFiber?.dispose()
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  }
}

/** Absolute file URL of one module shipped by the installed DSH runtime. */
function installedModuleUrl(packageName, relativePath) {
  const scope = path.dirname(process.env.DSH_INSTALL_DIR)
  return pathToFileURL(path.join(scope, packageName, ...relativePath.split('/'))).href
}

function makeAgent(sessionId) {
  return { id: sessionId, session: { id: sessionId } }
}

function makeRequest(sessionId, signal) {
  return markAgentLoopRequest(Object.freeze({
    provider: 'guard-test',
    model: 'mock',
    messages: [],
    sessionId,
    signal,
  }))
}

function makeOutcome() {
  return {
    sourceCalls: 0,
    diagnostics: [],
    committed: [],
  }
}

async function* sourceFrom(chunks) {
  for (const chunk of chunks) yield chunk
}

async function collectStream(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function textChunks(text, { includeFinish = true } = {}) {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ]
  if (includeFinish) chunks.push({ type: 'finish', reason: { kind: 'stop' } })
  return chunks
}

function toolChunks(calls, { finishReason = { kind: 'tool-calls' }, includeFinish = true } = {}) {
  const chunks = []
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]
    const id = call.id ?? ''
    const name = call.name ?? ''
    const args = call.args ?? '{}'
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id, name, argumentsDelta: args })
    chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } })
  }
  if (includeFinish) chunks.push({ type: 'finish', reason: finishReason })
  return chunks
}

function malformedOne(id = '', name = 'lookup') {
  return toolChunks([{ id, name, args: '{}' }])
}

function validOne(id = 'call-ok', name = 'lookup') {
  return toolChunks([{ id, name, args: '{}' }])
}

/**
 * Mirrors the relevant part of dsh-agent-loop's step loop:
 * stream -> synthetic/real error finish -> agent/request-error -> retry or
 * terminal LlmError; only successful finishes assemble and commit blocks.
 */
async function runLoop(ctx, {
  agent,
  turn = 1,
  step = 1,
  signal,
  attempts,
  outcome = makeOutcome(),
  retryPolicy = { mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
}) {
  try {
    while (true) {
      signal.throwIfAborted()
      const attemptIndex = outcome.sourceCalls
      outcome.sourceCalls += 1
      const request = makeRequest(agent.session.id, signal)
      const chunks = []
      let finish
      try {
        const stream = ctx.waterfall('llm/stream', request, () => sourceFrom(attempts(attemptIndex)))
        for await (const chunk of stream) {
          chunks.push(chunk)
          if (chunk.type === 'finish') finish = chunk.reason
        }
      } catch (error) {
        outcome.diagnostics.push({ chunks: [...chunks], thrown: error })
        throw error
      }

      const terminal = finish ?? { kind: 'stop' }
      if (terminal.kind === 'error' || terminal.kind === 'aborted') {
        outcome.diagnostics.push({ chunks: [...chunks], finish: terminal })
        const action = await ctx.waterfall(
          'agent/request-error',
          {
            agent,
            turn,
            step,
            provider: request.provider,
            failure: terminal.failure,
            retryPolicy,
            signal,
          },
          () => Promise.resolve(undefined),
        )
        signal.throwIfAborted()
        if (action?.kind !== 'retry') throw LlmError.fromFailure(terminal.failure)
        continue
      }

      const assembler = new BlockAssembler()
      for (const chunk of chunks) assembler.push(chunk)
      outcome.committed.push({ turn, step, content: assembler.blocks() })
      return { outcome, finish: terminal }
    }
  } catch (error) {
    outcome.error = error
    return { outcome, error }
  }
}

test('Config schema resolves the bounded ranges and leaves delay presence to the policy while keeping legacy rows loadable', () => {
  const defaults = Guard.Config({})
  assert.equal(typeof defaults.maxRetries.get, 'function', 'maxRetries must be a volatile live handle')
  assert.equal(typeof defaults.retryDelayMs.get, 'function', 'retryDelayMs must be a volatile live handle')
  assert.equal(typeof defaults.retryDelaysMs.get, 'function', 'the legacy array must be a volatile live handle so projection can show it')
  assert.equal(typeof defaults.statsRefresh.get, 'function', 'statsRefresh must be a volatile live handle')
  assert.equal(unwrap(defaults.maxRetries), 2)
  assert.equal(unwrap(defaults.retryDelayMs), undefined, 'an absent retryDelayMs must not be resolved to the 1000 ms default')
  assert.equal(unwrap(defaults.retryDelaysMs), undefined)
  assert.equal(unwrap(defaults.statsRefresh), 'eachBlock')
  const custom = Guard.Config({ maxRetries: 1, retryDelayMs: 750 })
  assert.equal(unwrap(custom.maxRetries), 1)
  assert.equal(unwrap(custom.retryDelayMs), 750)
  const maximum = Guard.Config({ maxRetries: 5, retryDelayMs: 10000 })
  assert.equal(unwrap(maximum.maxRetries), 5)
  assert.equal(unwrap(maximum.retryDelayMs), 10000)
  const noRetry = Guard.Config({ maxRetries: 0 })
  assert.equal(unwrap(noRetry.maxRetries), 0)
  assert.equal(unwrap(noRetry.retryDelayMs), undefined)
  for (const delay of [500, 10000]) {
    assert.equal(unwrap(Guard.Config({ retryDelayMs: delay }).retryDelayMs), delay)
  }
  for (const mode of ['eachBlock', 'every5m', 'off']) {
    assert.equal(unwrap(Guard.Config({ statsRefresh: mode }).statsRefresh), mode)
  }
  assert.throws(() => Guard.Config({ statsRefresh: 'never' }))
  assert.throws(() => Guard.Config({ statsRefresh: '' }))
  assert.throws(() => Guard.Config({ maxRetries: 6 }))
  assert.throws(() => Guard.Config({ maxRetries: -1 }))
  assert.throws(() => Guard.Config({ maxRetries: 1.5 }))
  assert.throws(() => Guard.Config({ retryDelayMs: 499 }))
  assert.throws(() => Guard.Config({ retryDelayMs: 10001 }))
  assert.throws(() => Guard.Config({ retryDelayMs: 500.5 }))

  // An older profile row carrying only the legacy array still passes schema
  // resolution; the engine reads and clips its first entry when no explicit
  // retryDelayMs was configured. The single value stays absent so a settings
  // projection cannot show a default that differs from the real wait.
  const legacy = Guard.Config({ maxRetries: 2, retryDelaysMs: [20000, 1] })
  assert.equal(unwrap(legacy.maxRetries), 2)
  assert.equal(unwrap(legacy.retryDelayMs), undefined)
  assert.deepEqual(unwrap(legacy.retryDelaysMs), [20000, 1])
  // Unusable historical values must stay loadable; the policy clips or
  // defaults them instead of the schema rejecting the whole row.
  const unusable = Guard.Config({ retryDelaysMs: 'not-an-array' })
  assert.equal(unwrap(unusable.retryDelaysMs), 'not-an-array')
  assert.deepEqual(normalizeConfig({ retryDelaysMs: unwrap(unusable.retryDelaysMs) }), { maxRetries: 2, retryDelayMs: 1000 })
  const precedence = Guard.Config({ maxRetries: 1, retryDelayMs: 700, retryDelaysMs: [2000] })
  assert.equal(unwrap(precedence.retryDelayMs), 700)
  assert.deepEqual(unwrap(precedence.retryDelaysMs), [2000])
})

test('rc.3 settings projection exposes the real legacy delay and never projects a default over an absent retryDelayMs', async () => {
  const { plainConfig, projectForm, volatileForm } = await import(
    installedModuleUrl('dsh-settings', 'lib/types/schema.js')
  )
  const form = volatileForm(Guard.Config)
  assert.ok(form, 'the plugin Config must keep volatile fields for the native form')
  const project = (raw) => projectForm(form, plainConfig(Guard.Config(raw)))

  // The rc.3 form keeps the legacy array because it is schema-declared, and
  // omits retryDelayMs because it has no schema default and was absent.
  const legacy = project({ maxRetries: 1, retryDelaysMs: [2000, 500] })
  assert.deepEqual(legacy, { maxRetries: 1, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock' })
  assert.equal(Object.hasOwn(legacy, 'retryDelayMs'), false)
  assert.equal(normalizeConfig(legacy).retryDelayMs, 2000, 'the projected legacy value is the delay the engine really uses')

  // Saving only the retry count or only the refresh mode adds no single
  // value, so the legacy first entry still governs after the save.
  const retriesOnly = project({ maxRetries: 3, retryDelaysMs: [2000, 500] })
  assert.deepEqual(retriesOnly, { maxRetries: 3, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock' })
  assert.equal(Object.hasOwn(retriesOnly, 'retryDelayMs'), false)
  assert.equal(normalizeConfig(retriesOnly).retryDelayMs, 2000)
  const refreshOnly = project({ maxRetries: 1, retryDelaysMs: [2000, 500], statsRefresh: 'every5m' })
  assert.deepEqual(refreshOnly, {
    maxRetries: 1, retryDelaysMs: [2000, 500], statsRefresh: 'every5m',
  })
  assert.equal(Object.hasOwn(refreshOnly, 'retryDelayMs'), false)
  assert.equal(normalizeConfig(refreshOnly).retryDelayMs, 2000)

  // An explicit new single value is projected and wins over the legacy array.
  const explicit = project({ maxRetries: 1, retryDelayMs: 800, retryDelaysMs: [2000, 500] })
  assert.deepEqual(explicit, {
    maxRetries: 1, retryDelayMs: 800, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock',
  })
  assert.equal(normalizeConfig(explicit).retryDelayMs, 800)
  const explicitDefault = project({ retryDelayMs: 1000, retryDelaysMs: [2000, 500] })
  assert.equal(explicitDefault.retryDelayMs, 1000, 'an explicit 1000 is distinguishable from an absent value and wins')
  assert.equal(normalizeConfig(explicitDefault).retryDelayMs, 1000)
  // A cleared single value (null) passes the optional schema number through
  // and is treated like an absent value, matching the Client's display.
  const cleared = project({ retryDelayMs: null, retryDelaysMs: [2000, 500] })
  assert.equal(cleared.retryDelayMs, null)
  assert.equal(normalizeConfig(cleared).retryDelayMs, 2000)

  // A default row projects neither delay field; the policy default is 2
  // retries with one uniform 1000 ms wait.
  const defaults = project({})
  assert.deepEqual(defaults, { maxRetries: 2, statsRefresh: 'eachBlock' })
  assert.equal(Object.hasOwn(defaults, 'retryDelayMs'), false)
  assert.equal(Object.hasOwn(defaults, 'retryDelaysMs'), false)
  assert.deepEqual(normalizeConfig(defaults), { maxRetries: 2, retryDelayMs: 1000 })

  // Unusable legacy arrays are projected as stored and still resolve to the
  // default; the schema does not reject old rows.
  const unusable = project({ retryDelaysMs: 'not-an-array' })
  assert.deepEqual(unusable, { maxRetries: 2, retryDelaysMs: 'not-an-array', statsRefresh: 'eachBlock' })
  assert.equal(normalizeConfig(unusable).retryDelayMs, 1000)
  const clipped = project({ retryDelaysMs: [20000, 1] })
  assert.equal(normalizeConfig(clipped).retryDelayMs, 10000)
  assert.equal(normalizeConfig(project({ retryDelaysMs: [100, 1] })).retryDelayMs, 500)
})

test('rc.3 settings mutate keeps a legacy delay when only the retry count or refresh mode changes', async () => {
  const settingsModule = await import(installedModuleUrl('dsh-settings', 'lib/index.js'))
  const SettingsForms = settingsModule.default
  assert.equal(typeof SettingsForms, 'function', 'the installed settings service must be loadable')

  const ctx = new Context()
  const profileHome = mkdtempSync(path.join(testTmpRoot, 'tool-call-guard-forms-'))
  const entry = {
    options: {
      id: 'tool-call-guard',
      name: '@aniu66y/dsh-tool-call-guard',
      config: { maxRetries: 1, retryDelaysMs: [2000, 500] },
    },
    inherited: {},
    inserted: true,
  }
  entry.fiber = ctx.plugin(Guard, entry.options.config)
  await entry.fiber

  // A minimal config editor over an in-memory row. It applies exactly the
  // native SettingsForms change callback, retains the new raw row, and
  // re-resolves it through the real Guard Config schema; nothing touches the
  // real profile (the Guard stats path uses the isolated test DSH_HOME).
  const editor = {
    entries: () => [entry],
    configuration: () => [{
      entry,
      inherited: structuredClone(entry.inherited),
      override: structuredClone(entry.options.config),
      inserted: true,
    }],
    async edit(row, change) {
      assert.equal(row, entry)
      const next = change(structuredClone(entry.options.config), structuredClone(entry.inherited))
      const previous = entry.fiber
      entry.options.config = next
      entry.fiber = ctx.plugin(Guard, next)
      await entry.fiber
      await previous.dispose()
    },
  }
  ctx.provide('configEditor', editor)
  ctx.provide('profileContext', { home: profileHome, dir: profileHome, installAnchor: profileHome })
  ctx.provide('loader', { await: async () => {} })
  let settingsFiber
  try {
    settingsFiber = ctx.plugin(SettingsForms)
    await settingsFiber
    const settings = ctx.get('settings')
    const read = () => settings.describe().find((row) => row.ns === 'tool-call-guard')

    const initial = read()
    assert.deepEqual(initial.value, { maxRetries: 1, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock' })
    assert.equal(Object.hasOwn(initial.value, 'retryDelayMs'), false)

    // One field mutation, exactly what the Client's form.set('maxRetries', 3)
    // submits. The legacy array must survive and no single value may appear.
    await settings.mutate('tool-call-guard', [{ op: 'set', path: ['maxRetries'], value: 3 }])
    const afterRetries = read()
    assert.deepEqual(afterRetries.value, { maxRetries: 3, retryDelaysMs: [2000, 500], statsRefresh: 'eachBlock' })
    assert.equal(Object.hasOwn(afterRetries.value, 'retryDelayMs'), false)
    assert.equal(normalizeConfig(afterRetries.value).retryDelayMs, 2000, 'a retries-only save must leave the legacy delay in force')
    assert.deepEqual(entry.options.config, { maxRetries: 3, retryDelaysMs: [2000, 500] }, 'the stored raw row keeps the legacy array and gains no single value')

    // Changing only the refresh mode behaves the same way.
    await settings.mutate('tool-call-guard', [{ op: 'set', path: ['statsRefresh'], value: 'every5m' }])
    const afterRefresh = read()
    assert.deepEqual(afterRefresh.value, { maxRetries: 3, retryDelaysMs: [2000, 500], statsRefresh: 'every5m' })
    assert.equal(Object.hasOwn(afterRefresh.value, 'retryDelayMs'), false)
    assert.equal(normalizeConfig(afterRefresh.value).retryDelayMs, 2000, 'a refresh-only save must leave the legacy delay in force')
    assert.deepEqual(entry.options.config, { maxRetries: 3, retryDelaysMs: [2000, 500], statsRefresh: 'every5m' })

    // Writing an explicit new delay adds the single value while keeping the
    // legacy array in place; the explicit value is projected and wins.
    await settings.mutate('tool-call-guard', [{ op: 'set', path: ['retryDelayMs'], value: 800 }])
    const afterExplicit = read()
    assert.deepEqual(afterExplicit.value, {
      maxRetries: 3, retryDelayMs: 800, retryDelaysMs: [2000, 500], statsRefresh: 'every5m',
    })
    assert.equal(normalizeConfig(afterExplicit.value).retryDelayMs, 800, 'the explicit new value wins over the legacy array')
    assert.deepEqual(entry.options.config, {
      maxRetries: 3, retryDelayMs: 800, retryDelaysMs: [2000, 500], statsRefresh: 'every5m',
    })
  } finally {
    await settingsFiber?.dispose?.()
    await entry.fiber?.dispose?.()
    await ctx.fiber.dispose()
    rmSync(profileHome, { recursive: true, force: true })
  }
})

test('typert manifest passes the installed loader validation and exposes the read and stream endpoints', () => {
  const manifest = validateTypertManifest('@aniu66y/dsh-tool-call-guard', TYPERT)
  assert.equal(manifest, TYPERT)
  assert.equal(manifest.invocations.length, 2)
  assert.equal(typertEndpoint(manifest.invocations[0]), 'toolCallGuard/stats')
  assert.equal(typertEndpoint(manifest.invocations[1]), 'toolCallGuard/watch')
  assert.equal(manifest.invocations[1].mode, 'stream')
})

test('the read-only stats endpoint is invocable through the installed Typert gateway with strict arguments', async () => {
  const ctx = new Context()
  let disposeTypert
  try {
    await ctx.plugin(TypertRegistry)
    disposeTypert = ctx.typert.register(TYPERT)
    ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
    await ctx.plugin(TypertGateway)
    await ctx.plugin(Guard, {})
    assert.equal(ctx.typert.local.get('toolCallGuard/stats'), TYPERT.invocations[0])
    const peer = {
      id: 'guard-test-peer',
      principal: { kind: 'owner' },
      signal: new AbortController().signal,
      interactions: 'none',
    }
    const out = await ctx.typertGateway.invoke({
      namespace: 'toolCallGuard',
      method: 'stats',
      args: { args: {} },
      peer,
    })
    assert.deepEqual(out, { totalBlocked: readStoredCount() })
    await assert.rejects(
      ctx.typertGateway.invoke({ namespace: 'toolCallGuard', method: 'stats', args: {}, peer }),
      (error) => error?.code === 'gateway/arguments-invalid' || /arguments-invalid/.test(String(error?.message)),
    )
    await assert.rejects(
      ctx.typertGateway.invoke({ namespace: 'toolCallGuard', method: 'missing', args: { args: {} }, peer }),
      (error) => error?.code === 'gateway/invocation-unavailable' || /invocation-unavailable/.test(String(error?.message)),
    )
  } finally {
    try {
      disposeTypert?.()
    } catch {
      // Context disposal below also releases root-owned registrations.
    }
    await ctx.fiber.dispose()
  }
})

test('the watch stream Remote pushes an opening snapshot and one snapshot per actual interception through the installed gateway', async () => {
  const ctx = new Context()
  let disposeTypert
  try {
    await ctx.plugin(TypertRegistry)
    disposeTypert = ctx.typert.register(TYPERT)
    ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
    await ctx.plugin(TypertGateway)
    const guardFiber = ctx.plugin(Guard, { maxRetries: 2, retryDelayMs: 500 })
    await guardFiber
    const service = ctx.get('toolCallGuard')
    assert.equal(typeof service.watch, 'function')
    const baseline = (await service.stats()).totalBlocked
    const peer = {
      id: 'guard-watch-peer',
      principal: { kind: 'owner' },
      signal: new AbortController().signal,
      interactions: 'none',
    }
    const callController = new AbortController()
    const stream = await ctx.typertGateway.stream({
      namespace: 'toolCallGuard',
      method: 'watch',
      args: { args: {} },
      peer,
      signal: callController.signal,
    })
    const iterator = stream[Symbol.asyncIterator]()
    try {
      assert.deepEqual((await iterator.next()).value, { totalBlocked: baseline })
      assert.equal(service.watchSubscriberCount(), 1, 'one active watch subscription is held')

      // One malformed attempt recovered by the first retry: one actual interception.
      const recovered = await runLoop(ctx, {
        agent: makeAgent('s-watch-recovered'),
        signal: new AbortController().signal,
        attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-watch-ok'),
      })
      assert.equal(recovered.error, undefined)
      assert.deepEqual((await iterator.next()).value, { totalBlocked: baseline + 1 })

      // Exhaustion with two retries: three actual interceptions, three pushes.
      const exhausted = await runLoop(ctx, {
        agent: makeAgent('s-watch-exhausted'),
        signal: new AbortController().signal,
        attempts: () => malformedOne(),
      })
      assert.equal(exhausted.error?.code, EMPTY)
      for (const expected of [baseline + 2, baseline + 3, baseline + 4]) {
        assert.deepEqual((await iterator.next()).value, { totalBlocked: expected })
      }

      // A valid batch is not an interception, so the push stream stays quiet.
      const valid = await runLoop(ctx, {
        agent: makeAgent('s-watch-valid'),
        signal: new AbortController().signal,
        attempts: () => validOne('call-watch-valid'),
      })
      assert.equal(valid.error, undefined)
      const idleNext = iterator.next()
      const idle = await Promise.race([
        idleNext.then(() => 'item', () => 'failed'),
        sleep(100).then(() => 'quiet'),
      ])
      assert.equal(idle, 'quiet', 'no stream item may be pushed without an actual interception')
      assert.deepEqual(await service.stats(), { totalBlocked: baseline + 4 })
    } finally {
      // Cancellation is what a real stream dispose sends; it also wakes a
      // pending next() before the Gateway closes the inner generator.
      callController.abort()
      try { await iterator.return?.() } catch { /* already cancelled */ }
    }
    assert.equal(service.watchSubscriberCount(), 0, 'closing the stream releases its subscription')
    await assert.rejects(
      ctx.typertGateway.invoke({ namespace: 'toolCallGuard', method: 'watch', args: { args: {} }, peer }),
      (error) => error?.code === 'gateway/signature-invalid' || /signature-invalid/.test(String(error?.message)),
      'a stream endpoint must not be callable through the unary invocation path',
    )
    await guardFiber.dispose()
  } finally {
    try {
      disposeTypert?.()
    } catch {
      // Context disposal below also releases root-owned registrations.
    }
    await ctx.fiber.dispose()
  }
})

test('real DSH Client RPC and mux WebSocket reach the registered guard over loopback HTTP', async () => {
  const fixture = await mountRealtimeGuardFixture()
  try {
    const baseline = readStoredCount()
    const read = await fixture.ns.stats({})
    assert.deepEqual(read, { ok: true, value: { totalBlocked: baseline } }, 'unary stats travels as a real HTTP POST and returns the persisted count')

    const handle = await fixture.ns.watch({})
    const iterator = handle[Symbol.asyncIterator]()
    try {
      const opening = await withTimeout(iterator.next(), 5000, 'watch opening item')
      assert.deepEqual(opening.value, { totalBlocked: baseline }, 'the opening snapshot arrives over the real mux WebSocket')

      const intercepted = await runLoop(fixture.ctx, {
        agent: makeAgent('s-real-http-watch'),
        signal: new AbortController().signal,
        attempts: () => malformedOne(),
      })
      assert.equal(intercepted.error?.code, EMPTY)
      const pushed = await withTimeout(iterator.next(), 5000, 'watch interception item')
      assert.deepEqual(pushed.value, { totalBlocked: baseline + 1 }, 'one interception pushes exactly one updated snapshot')

      assert.deepEqual(await fixture.ns.stats({}), { ok: true, value: { totalBlocked: baseline + 1 } }, 'the HTTP read observes the pushed count')
    } finally {
      await iterator.return?.()
    }
  } finally {
    await disposeRealtimeGuardFixture(fixture)
  }
})

test('an unregistered Host Typert manifest reproduces the real HTTP 404 and stream invocation-unavailable failures', async () => {
  const fixture = await mountRealtimeGuardFixture({ registerTypert: false })
  try {
    const read = await fixture.ns.stats({})
    assert.equal(read.ok, false, 'the unary path returns a failed RemoteResult')
    assert.equal(read.error.code, 'gateway/internal')
    assert.match(read.error.message, /client api: toolCallGuard\/stats failed: transport failure for \/api\/toolCallGuard\/stats: HTTP 404/)

    const handle = await fixture.ns.watch({})
    const iterator = handle[Symbol.asyncIterator]()
    try {
      await assert.rejects(
        withTimeout(iterator.next(), 5000, 'stale watch open'),
        (error) => {
          assert.equal(error?.code, 'gateway/invocation-unavailable')
          assert.match(error.message, /toolCallGuard\/watch: no active Remote method exports this endpoint/)
          return true
        },
        'the stream path reports the unregistered endpoint instead of ending quietly',
      )
    } finally {
      await iterator.return?.()
    }
  } finally {
    await disposeRealtimeGuardFixture(fixture)
  }
})

test('statsRefresh is display-only: every mode counts and persists each interception identically', async () => {
  for (const mode of ['eachBlock', 'every5m', 'off']) {
    const { ctx, fiber } = await mountGuard({ maxRetries: 0, retryDelayMs: 500, statsRefresh: mode })
    try {
      const service = ctx.get('toolCallGuard')
      const before = (await service.stats()).totalBlocked
      const watcher = service.watch({})[Symbol.asyncIterator]()
      try {
        assert.deepEqual((await watcher.next()).value, { totalBlocked: before })
        assert.equal(service.watchSubscriberCount(), 1)
        const result = await runLoop(ctx, {
          agent: makeAgent(`s-refresh-${mode}`),
          signal: new AbortController().signal,
          attempts: () => malformedOne(),
        })
        assert.equal(result.error?.code, EMPTY, mode)
        assert.deepEqual((await watcher.next()).value, { totalBlocked: before + 1 }, mode)
        await waitForCount(before + 1)
        assert.deepEqual(await service.stats(), { totalBlocked: before + 1 }, mode)
      } finally {
        await watcher.return()
      }
      assert.equal(service.watchSubscriberCount(), 0, mode)
    } finally {
      await disposeContext(ctx, fiber)
    }
  }
})

test('plugin disposal ends live watch streams and releases their counter subscriptions', async () => {
  const { ctx, fiber } = await mountGuard({ maxRetries: 0, retryDelayMs: 500 })
  const service = ctx.get('toolCallGuard')
  const watcher = service.watch({})[Symbol.asyncIterator]()
  try {
    assert.deepEqual((await watcher.next()).value, { totalBlocked: (await service.stats()).totalBlocked })
    assert.equal(service.watchSubscriberCount(), 1)
    const pending = watcher.next()
    await fiber.dispose()
    const ended = await Promise.race([
      pending,
      sleep(500).then(() => 'still-open'),
    ])
    assert.notEqual(ended, 'still-open', 'plugin disposal must wake a pending watch')
    assert.equal(ended.done, true)
    assert.equal(service.watchSubscriberCount(), 0)
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A1/A3: text deltas pass immediately and the terminal finish is held only until validation', async () => {
  const { ctx, fiber } = await mountGuard()
  try {
    const controller = new AbortController()
    const request = makeRequest('s-latency', controller.signal)
    const expected = textChunks('hello')
    let releaseGate
    const gate = new Promise((resolve) => { releaseGate = resolve })
    let timer
    try {
      async function* gatedSource() {
        yield expected[0]
        yield expected[1]
        await gate
        yield expected[2]
        yield expected[3]
      }
      const iterator = ctx.waterfall('llm/stream', request, gatedSource)[Symbol.asyncIterator]()
      const first = await Promise.race([
        iterator.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('text delta was buffered behind finish')), 300)
        }),
      ])
      clearTimeout(timer)
      assert.equal(first.done, false)
      assert.deepEqual(first.value, expected[0])

      releaseGate()
      const rest = []
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        rest.push(next.value)
      }
      assert.deepEqual([first.value, ...rest], expected)

      const result = await runLoop(ctx, {
        agent: makeAgent('s-text-commit'),
        signal: controller.signal,
        attempts: () => textChunks('visible answer'),
      })
      assert.equal(result.error, undefined)
      assert.equal(result.outcome.sourceCalls, 1)
      assert.equal(result.outcome.diagnostics.length, 0)
      assert.deepEqual(result.outcome.committed[0].content, [{ type: 'text', text: 'visible answer' }])
    } finally {
      clearTimeout(timer)
      releaseGate?.()
    }
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('only marked agent-loop requests are guarded; direct llm.stream calls pass through unchanged', async () => {
  const { ctx, fiber } = await mountGuard()
  try {
    const direct = Object.freeze({
      provider: 'guard-test',
      model: 'mock',
      messages: [],
      sessionId: 's-direct-call',
    })
    assert.equal(isAgentLoopRequest(direct), false)
    const malformedDirect = malformedOne()
    const result = await collectStream(
      ctx.waterfall('llm/stream', direct, () => sourceFrom(malformedDirect)),
    )
    assert.deepEqual(result, malformedDirect)
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A2/A7/A8: parallel legal calls, empty arguments, unknown names, and invalid argument JSON remain native', async () => {
  const { ctx, fiber } = await mountGuard()
  try {
    const calls = [
      { id: 'call-a', name: 'lookup', args: '{}' },
      { id: 'call-b', name: 'not_a_registered_tool', args: '{bad json' },
      { id: 'call-c', name: 'browser', args: '{"url":"https://example.invalid"}' },
    ]
    const expectedChunks = toolChunks(calls)
    const controller = new AbortController()
    const request = makeRequest('s-valid-tools', controller.signal)
    const streamed = await collectStream(ctx.waterfall('llm/stream', request, () => sourceFrom(expectedChunks)))
    assert.deepEqual(streamed, expectedChunks)

    const result = await runLoop(ctx, {
      agent: makeAgent('s-valid-tools-commit'),
      signal: controller.signal,
      attempts: () => toolChunks(calls),
    })
    assert.equal(result.error, undefined)
    assert.equal(result.outcome.sourceCalls, 1)
    assert.equal(result.outcome.diagnostics.length, 0)
    assert.deepEqual(result.outcome.committed[0].content, [
      { type: 'tool-call', id: 'call-a', name: 'lookup', arguments: '{}' },
      { type: 'tool-call', id: 'call-b', name: 'not_a_registered_tool', arguments: '{bad json' },
      { type: 'tool-call', id: 'call-c', name: 'browser', arguments: '{"url":"https://example.invalid"}' },
    ])
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A4/A5/A6/A10: empty or whitespace fields reject the entire batch, retry twice, then end with a friendly error', async (t) => {
  const cases = [
    { label: 'empty id', calls: [{ id: '', name: 'lookup', args: '{}' }] },
    { label: 'empty name', calls: [{ id: 'call-1', name: '', args: '{}' }] },
    { label: 'whitespace id and name', calls: [{ id: ' \t', name: '\n ', args: '{}' }] },
    {
      label: 'mixed valid and malformed parallel batch',
      calls: [
        { id: 'call-valid-first', name: 'lookup', args: '{}' },
        { id: '   ', name: 'lookup', args: '{}' },
        { id: 'call-valid-last', name: 'other', args: '{}' },
      ],
    },
  ]

  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      const { ctx, fiber } = await mountGuard({ retryDelayMs: 500 })
      try {
        const controller = new AbortController()
        const result = await runLoop(ctx, {
          agent: makeAgent(`s-${testCase.label}`),
          signal: controller.signal,
          attempts: () => toolChunks(testCase.calls),
        })
        assert.equal(result.outcome.sourceCalls, 3)
        assert.equal(result.outcome.committed.length, 0)
        assert.equal(result.outcome.diagnostics.length, 3)
        for (const diagnostic of result.outcome.diagnostics.slice(0, 2)) {
          assert.equal(diagnostic.finish.kind, 'error')
          assert.equal(diagnostic.finish.failure.code, EMPTY)
          const lastChunk = diagnostic.chunks.at(-1)
          assert.equal(lastChunk.type, 'finish')
          assert.equal(lastChunk.reason.kind, 'error')
          assert.equal(lastChunk.reason.failure.code, EMPTY)
          assert.equal(diagnostic.chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'tool-calls'), false)
        }
        const third = result.outcome.diagnostics[2]
        assert.equal(third.thrown instanceof LlmError, true)
        assert.equal(third.thrown.code, EMPTY)
        assert.equal(third.thrown.failure.code, EMPTY)
        assert.equal(result.error, third.thrown)
        assert.match(result.error.message, /Tool Call Guard/)
        assert.match(result.error.message, /已拦截畸形的工具调用/)
        assert.match(result.error.message, /自动重试 2 次后仍未恢复/)
        assert.equal(third.chunks.some((chunk) => chunk.type === 'finish'), false)
      } finally {
        await disposeContext(ctx, fiber)
      }
    })
  }
})

test('A9: a valid first retry or second retry closes the turn and commits only the good attempt', async (t) => {
  await t.test('recovers after retry 1', async () => {
    const { ctx, fiber } = await mountGuard({ retryDelayMs: 500 })
    try {
      const result = await runLoop(ctx, {
        agent: makeAgent('s-retry-1'),
        signal: new AbortController().signal,
        attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-recovered-1'),
      })
      assert.equal(result.error, undefined)
      assert.equal(result.outcome.sourceCalls, 2)
      assert.equal(result.outcome.diagnostics.length, 1)
      assert.equal(result.outcome.committed.length, 1)
      assert.equal(result.outcome.committed[0].content.at(-1).id, 'call-recovered-1')
      assert.equal(result.finish.kind, 'tool-calls')
    } finally {
      await disposeContext(ctx, fiber)
    }
  })

  await t.test('recovers after retry 2', async () => {
    const { ctx, fiber } = await mountGuard({ retryDelayMs: 500 })
    try {
      const result = await runLoop(ctx, {
        agent: makeAgent('s-retry-2'),
        signal: new AbortController().signal,
        attempts: (attempt) => attempt < 2 ? malformedOne('', 'lookup') : validOne('call-recovered-2'),
      })
      assert.equal(result.error, undefined)
      assert.equal(result.outcome.sourceCalls, 3)
      assert.equal(result.outcome.diagnostics.length, 2)
      assert.equal(result.outcome.committed.length, 1)
      assert.equal(result.outcome.committed[0].content.at(-1).id, 'call-recovered-2')
    } finally {
      await disposeContext(ctx, fiber)
    }
  })
})

test('boundary maxRetries=5: six interceptions exhaust with a friendly error and recovery on the sixth attempt commits', async () => {
  const { ctx, fiber } = await mountGuard({ maxRetries: 5, retryDelayMs: 500 })
  try {
    const service = ctx.get('toolCallGuard')
    assert.ok(service, 'the toolCallGuard stats service must be mounted')
    const before = (await service.stats()).totalBlocked

    const exhausted = await runLoop(ctx, {
      agent: makeAgent('s-five-exhausted'),
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(exhausted.outcome.sourceCalls, 6, 'five retries mean first attempt plus five more')
    assert.equal(exhausted.outcome.committed.length, 0)
    assert.equal(exhausted.outcome.diagnostics.length, 6)
    assert.equal(exhausted.error?.code, EMPTY)
    assert.match(exhausted.error.message, /自动重试 5 次后仍未恢复/)
    const last = exhausted.outcome.diagnostics[5]
    assert.equal(last.thrown instanceof LlmError, true)
    assert.equal(last.chunks.some((chunk) => chunk.type === 'finish'), false)
    for (const diagnostic of exhausted.outcome.diagnostics.slice(0, 5)) {
      assert.equal(diagnostic.finish.kind, 'error')
      assert.equal(diagnostic.finish.failure.code, EMPTY)
      assert.equal(diagnostic.chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'tool-calls'), false)
    }
    assert.deepEqual(await service.stats(), { totalBlocked: before + 6 }, 'six actual interceptions must be counted')

    const recovered = await runLoop(ctx, {
      agent: makeAgent('s-five-recovered'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 5 ? validOne('call-after-five') : malformedOne(),
    })
    assert.equal(recovered.error, undefined)
    assert.equal(recovered.outcome.sourceCalls, 6)
    assert.equal(recovered.outcome.diagnostics.length, 5)
    assert.equal(recovered.outcome.committed.length, 1)
    assert.equal(recovered.outcome.committed[0].content.at(-1).id, 'call-after-five')
    assert.deepEqual(await service.stats(), { totalBlocked: before + 11 }, 'only the five malformed attempts of the recovery count')
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('legacy retryDelaysMs rows use the first entry clipped to the new range; an explicit retryDelayMs wins', async () => {
  const legacyMount = await mountGuard({ maxRetries: 1, retryDelaysMs: [2000, 500] })
  try {
    const startedAt = performance.now()
    const result = await runLoop(legacyMount.ctx, {
      agent: makeAgent('s-legacy-first'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-legacy-first'),
    })
    const elapsed = performance.now() - startedAt
    assert.equal(result.error, undefined)
    assert.equal(result.outcome.sourceCalls, 2)
    assert.equal(result.outcome.committed[0].content.at(-1).id, 'call-legacy-first')
    assert.ok(elapsed >= 1800, `legacy first entry (2000 ms) must govern the wait; observed ${elapsed.toFixed(1)} ms`)
  } finally {
    await disposeContext(legacyMount.ctx, legacyMount.fiber)
  }

  const clampMount = await mountGuard({ maxRetries: 1, retryDelaysMs: [1, 2000] })
  try {
    const startedAt = performance.now()
    const result = await runLoop(clampMount.ctx, {
      agent: makeAgent('s-legacy-clamped'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-legacy-clamped'),
    })
    const elapsed = performance.now() - startedAt
    assert.equal(result.error, undefined)
    assert.equal(result.outcome.sourceCalls, 2)
    assert.ok(elapsed >= 450, `legacy 1 ms first entry must be raised to the 500 ms minimum; observed ${elapsed.toFixed(1)} ms`)
    assert.ok(elapsed < 1800, `legacy second entry (2000 ms) must not be used; observed ${elapsed.toFixed(1)} ms`)
  } finally {
    await disposeContext(clampMount.ctx, clampMount.fiber)
  }

  const precedenceMount = await mountGuard({ maxRetries: 1, retryDelayMs: 500, retryDelaysMs: [2000, 500] })
  try {
    const startedAt = performance.now()
    const result = await runLoop(precedenceMount.ctx, {
      agent: makeAgent('s-legacy-precedence'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-legacy-precedence'),
    })
    const elapsed = performance.now() - startedAt
    assert.equal(result.error, undefined)
    assert.equal(result.outcome.sourceCalls, 2)
    assert.ok(elapsed >= 450, `explicit retryDelayMs (500 ms) must be used; observed ${elapsed.toFixed(1)} ms`)
    assert.ok(elapsed < 1800, `legacy 2000 ms delay must not override explicit retryDelayMs; observed ${elapsed.toFixed(1)} ms`)
  } finally {
    await disposeContext(precedenceMount.ctx, precedenceMount.fiber)
  }
})

test('a live save from a legacy-only row to an explicit retryDelayMs switches from the legacy first entry to the new value', async () => {
  const ctx = new Context()
  const live = { maxRetries: 1, retryDelayMs: 500 }
  const rawConfig = { maxRetries: 1, retryDelaysMs: [2000, 500] }
  const handles = {
    maxRetries: { get: () => live.maxRetries },
    retryDelayMs: { get: () => live.retryDelayMs },
  }
  const fiber = ctx.plugin((pluginCtx) => {
    installGuard(pluginCtx, handles, {
      isAgentLoopRequest,
      LlmError,
      BlockAssembler,
      stats: { increment: () => Promise.resolve(0) },
      logger: { warn() {}, info() {} },
    })
  }, rawConfig)
  await fiber
  try {
    const beforeStartedAt = performance.now()
    const before = await runLoop(ctx, {
      agent: makeAgent('s-migrate-before'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-before-save'),
    })
    const beforeElapsed = performance.now() - beforeStartedAt
    assert.equal(before.error, undefined)
    assert.equal(before.outcome.sourceCalls, 2)
    assert.ok(beforeElapsed >= 1800, `before saving, the legacy first entry (2000 ms) must govern; observed ${beforeElapsed.toFixed(1)} ms`)

    // Mirror the Loader's volatile-only save: the raw row config gains the
    // explicit single value and the running handle receives the same value.
    rawConfig.retryDelayMs = 500
    live.retryDelayMs = 500
    const afterStartedAt = performance.now()
    const after = await runLoop(ctx, {
      agent: makeAgent('s-migrate-after'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-after-save'),
    })
    const afterElapsed = performance.now() - afterStartedAt
    assert.equal(after.error, undefined)
    assert.equal(after.outcome.sourceCalls, 2)
    assert.equal(after.outcome.committed[0].content.at(-1).id, 'call-after-save')
    assert.ok(afterElapsed >= 450, `after saving, retryDelayMs (500 ms) must govern; observed ${afterElapsed.toFixed(1)} ms`)
    assert.ok(afterElapsed < 1800, `the legacy 2000 ms entry must no longer apply after saving; observed ${afterElapsed.toFixed(1)} ms`)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('default retries each wait one uniform 1000 ms delay', async () => {
  const { ctx, fiber } = await mountGuard({})
  try {
    const startedAt = performance.now()
    const attemptStarts = []
    const result = await runLoop(ctx, {
      agent: makeAgent('s-default-delay'),
      signal: new AbortController().signal,
      attempts: (attempt) => {
        attemptStarts.push(performance.now())
        return attempt < 2 ? malformedOne() : validOne('call-after-default-delays')
      },
    })
    const elapsed = performance.now() - startedAt
    assert.equal(result.error, undefined)
    assert.equal(result.outcome.sourceCalls, 3)
    assert.equal(result.outcome.committed.length, 1)
    assert.ok(elapsed >= 1950, `expected at least ~2000 ms total retry delay, observed ${elapsed.toFixed(1)} ms`)
    assert.ok(elapsed < 3600, `default retries must not use a longer schedule: observed ${elapsed.toFixed(1)} ms`)
    assert.equal(attemptStarts.length, 3)
    for (let index = 1; index < attemptStarts.length; index += 1) {
      const gap = attemptStarts[index] - attemptStarts[index - 1]
      assert.ok(gap >= 950, `retry ${index} must wait the default 1000 ms; observed ${gap.toFixed(1)} ms`)
      assert.ok(gap < 1900, `retry ${index} must not wait longer than the default; observed ${gap.toFixed(1)} ms`)
    }
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A11: cancellation in the retry wait terminates promptly, clears state, and a later turn gets a fresh budget', async () => {
  const { ctx, fiber } = await mountGuard({ retryDelayMs: 500 })
  try {
    const agent = makeAgent('s-cancel')
    const controller = new AbortController()
    const outcome = makeOutcome()
    const running = runLoop(ctx, {
      agent,
      signal: controller.signal,
      attempts: () => malformedOne(),
      outcome,
    })
    const waitStart = Date.now()
    while (outcome.diagnostics.length === 0 && Date.now() - waitStart < 1000) await sleep(2)
    assert.equal(outcome.diagnostics.length, 1, 'first attempt should have reached retry scheduling')
    await sleep(15)
    const abortAt = performance.now()
    controller.abort()
    const cancelled = await running
    const cancelElapsed = performance.now() - abortAt
    assert.equal(controller.signal.aborted, true)
    assert.ok(cancelElapsed < 120, `cancel should wake wait immediately; took ${cancelElapsed.toFixed(1)} ms`)
    assert.equal(cancelled.outcome.sourceCalls, 1)
    assert.equal(cancelled.outcome.committed.length, 0)
    assert.equal(cancelled.error?.name, 'AbortError')

    const fresh = await runLoop(ctx, {
      agent,
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(fresh.outcome.sourceCalls, 3, 'post-cancel sequence must receive both retries again')
    assert.equal(fresh.outcome.committed.length, 0)
    assert.equal(fresh.error?.code, EMPTY)
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A13: an unbounded always-mode sink cannot bypass the guard in either load order; third malformed throws in the stream', async (t) => {
  for (const sinkFirst of [false, true]) {
    await t.test(sinkFirst ? 'always sink mounted before guard' : 'always sink mounted after guard', async () => {
      let sinkCalls = 0
      const { ctx, fiber } = await mountGuard(
        { retryDelayMs: 500 },
        (ctxBefore) => {
          if (!sinkFirst) return
          ctxBefore.on('agent/request-error', async () => {
            sinkCalls += 1
            return { kind: 'retry' }
          })
        },
      )
      if (!sinkFirst) {
        ctx.on('agent/request-error', async () => {
          sinkCalls += 1
          return { kind: 'retry' }
        })
      }
      try {
        const result = await runLoop(ctx, {
          agent: makeAgent(`s-always-${sinkFirst}`),
          signal: new AbortController().signal,
          attempts: () => malformedOne(),
        })
        assert.equal(result.error?.code, EMPTY)
        assert.equal(result.outcome.sourceCalls, 3, 'stream must be called exactly three times')
        assert.equal(sinkCalls, 0, 'always-mode listener must never own EMPTY_TOOL_CALL')
        assert.equal(result.outcome.committed.length, 0)
        assert.equal(result.outcome.diagnostics.length, 3)
        assert.equal(result.outcome.diagnostics[2].thrown instanceof LlmError, true)

        const delegated = await ctx.waterfall(
          'agent/request-error',
          {
            agent: makeAgent('s-other-error'),
            turn: 1,
            step: 1,
            provider: 'mock',
            failure: { message: 'rate limited', code: 'RATE_LIMIT' },
            retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
            signal: new AbortController().signal,
          },
          () => Promise.resolve({ kind: 'downstream-default' }),
        )
        assert.deepEqual(delegated, { kind: 'retry' })
        assert.equal(sinkCalls, 1, 'non-EMPTY_TOOL_CALL failures must remain with other handlers')
      } finally {
        await disposeContext(ctx, fiber)
      }
    })
  }
})

test('A12: main and child agents retry concurrently without sharing counters', async () => {
  const { ctx, fiber } = await mountGuard({ retryDelayMs: 500 })
  try {
    const main = makeAgent('session-main')
    const child = makeAgent('session-child')
    const [mainResult, childResult] = await Promise.all([
      runLoop(ctx, {
        agent: main,
        signal: new AbortController().signal,
        attempts: () => malformedOne(),
      }),
      runLoop(ctx, {
        agent: child,
        signal: new AbortController().signal,
        attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-child'),
      }),
    ])
    assert.equal(mainResult.outcome.sourceCalls, 3)
    assert.equal(mainResult.outcome.committed.length, 0)
    assert.equal(mainResult.error?.code, EMPTY)
    assert.equal(childResult.error, undefined)
    assert.equal(childResult.outcome.sourceCalls, 2)
    assert.equal(childResult.outcome.committed.length, 1)
    assert.equal(childResult.outcome.committed[0].content.at(-1).id, 'call-child')
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('retry bookkeeping is isolated by session + agent + turn + step, including object identity', async () => {
  const { ctx, fiber } = await mountGuard({ maxRetries: 1, retryDelayMs: 500 })
  try {
    const agentA = makeAgent('shared-session-id')
    const agentB = makeAgent('shared-session-id')
    const payload = (agent, turn, step) => ({
      agent,
      turn,
      step,
      provider: 'mock',
      failure: { message: 'blocked', code: EMPTY },
      retryPolicy: undefined,
      signal: new AbortController().signal,
    })
    const inner = () => Promise.resolve('default')

    assert.deepEqual(await ctx.waterfall('agent/request-error', payload(agentA, 1, 1), inner), { kind: 'retry' })
    assert.equal(await ctx.waterfall('agent/request-error', payload(agentA, 1, 1), inner), undefined)
    assert.deepEqual(await ctx.waterfall('agent/request-error', payload(agentA, 2, 1), inner), { kind: 'retry' })
    assert.deepEqual(await ctx.waterfall('agent/request-error', payload(agentA, 1, 2), inner), { kind: 'retry' })
    assert.deepEqual(await ctx.waterfall('agent/request-error', payload(agentB, 1, 1), inner), { kind: 'retry' })
    assert.deepEqual(
      await ctx.waterfall('agent/request-error', {
        ...payload(agentA, 1, 1),
        failure: { message: 'different failure', code: 'RATE_LIMIT' },
      }, inner),
      'default',
    )
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A15/A16: max-tokens, provider errors, and absent finish follow native semantics', async () => {
  const { ctx, fiber } = await mountGuard({ maxRetries: 0 })
  try {
    const controller = new AbortController()
    const request = (id) => makeRequest(id, controller.signal)

    const truncated = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: '', name: '', argumentsDelta: '{"q"' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]
    const truncatedOut = await collectStream(ctx.waterfall('llm/stream', request('s-truncated'), () => sourceFrom(truncated)))
    assert.deepEqual(truncatedOut, truncated, 'max-tokens pass-through must not be replaced by EMPTY_TOOL_CALL')

    const providerError = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: '', name: '', argumentsDelta: '{"q"' },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } },
    ]
    const providerErrorOut = await collectStream(ctx.waterfall('llm/stream', request('s-provider-error'), () => sourceFrom(providerError)))
    assert.deepEqual(providerErrorOut, providerError, 'an adapter error finish must be preserved exactly')

    const aborted = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: '', name: '', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } } },
    ]
    const abortedOut = await collectStream(ctx.waterfall('llm/stream', request('s-aborted-finish'), () => sourceFrom(aborted)))
    assert.deepEqual(abortedOut, aborted)

    const validWithoutFinish = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-open', name: 'lookup', argumentsDelta: '{}' },
    ]
    const openOut = await collectStream(ctx.waterfall('llm/stream', request('s-open-valid'), () => sourceFrom(validWithoutFinish)))
    assert.deepEqual(openOut, validWithoutFinish, 'a valid stream with no finish keeps native default stop semantics without a new finish chunk')

    const malformedWithoutFinish = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: '', name: '', argumentsDelta: '{}' },
    ]
    const malformedOut = await collectStream(ctx.waterfall('llm/stream', request('s-open-bad'), () => sourceFrom(malformedWithoutFinish)))
    assert.deepEqual(malformedOut.slice(0, malformedWithoutFinish.length), malformedWithoutFinish)
    assert.equal(malformedOut.length, malformedWithoutFinish.length + 1)
    assert.equal(malformedOut.at(-1).type, 'finish')
    assert.equal(malformedOut.at(-1).reason.kind, 'error')
    assert.equal(malformedOut.at(-1).reason.failure.code, EMPTY)
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A14: success, turn end, and step end clear counters so later malformed steps get the full budget again', async () => {
  const { ctx, fiber } = await mountGuard({ maxRetries: 1, retryDelayMs: 500 })
  try {
    const agent = makeAgent('s-clean-success')
    const first = await runLoop(ctx, {
      agent,
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-first-turn'),
    })
    assert.equal(first.error, undefined)
    assert.equal(first.outcome.sourceCalls, 2)

    const second = await runLoop(ctx, {
      agent,
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(second.error?.code, EMPTY)
    assert.equal(second.outcome.sourceCalls, 2, 'success must have cleared retry usage before the next turn')

    // A manually scheduled first retry is interrupted by turn/end before the
    // harness consumes it; the next turn must start at zero, not carry one use.
    const eventAgent = makeAgent('s-clean-turn-end')
    const retry = await ctx.waterfall(
      'agent/request-error',
      {
        agent: eventAgent,
        turn: 7,
        step: 1,
        provider: 'mock',
        failure: { message: 'blocked', code: EMPTY },
        retryPolicy: undefined,
        signal: new AbortController().signal,
      },
      () => Promise.resolve(undefined),
    )
    assert.deepEqual(retry, { kind: 'retry' })
    ctx.emit('session/event', eventAgent.session, { type: 'turn/end', turn: 7, reason: { kind: 'error' } })
    const afterTurnEnd = await runLoop(ctx, {
      agent: eventAgent,
      turn: 8,
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(afterTurnEnd.error?.code, EMPTY)
    assert.equal(afterTurnEnd.outcome.sourceCalls, 2, 'turn/end must have cleared pending retry usage')
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('plugin disposal aborts and clears an active retry wait and removes both hooks', async () => {
  const { ctx, fiber } = await mountGuard({ retryDelayMs: 5000 })
  try {
    const outcome = makeOutcome()
    const agent = makeAgent('s-dispose-wait')
    const running = runLoop(ctx, {
      agent,
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
      outcome,
    })
    const waitStart = Date.now()
    while (outcome.diagnostics.length === 0 && Date.now() - waitStart < 1000) await sleep(2)
    assert.equal(outcome.diagnostics.length, 1)
    await sleep(15)
    const disposeAt = performance.now()
    await fiber.dispose()
    const result = await running
    const disposeElapsed = performance.now() - disposeAt
    assert.ok(disposeElapsed < 150, `plugin disposal should wake the pending wait; took ${disposeElapsed.toFixed(1)} ms`)
    assert.equal(result.outcome.sourceCalls, 1)
    assert.equal(result.outcome.committed.length, 0)
    assert.equal(result.error?.code, EMPTY)

    const chunks = textChunks('after dispose')
    const request = makeRequest('s-after-dispose', new AbortController().signal)
    const passthrough = await collectStream(ctx.waterfall('llm/stream', request, () => sourceFrom(chunks)))
    assert.deepEqual(passthrough, chunks, 'llm/stream listener must be removed on disposal')
    const delegated = await ctx.waterfall(
      'agent/request-error',
      {
        agent,
        turn: 3,
        step: 1,
        provider: 'mock',
        failure: { message: 'blocked', code: EMPTY },
        retryPolicy: undefined,
        signal: new AbortController().signal,
      },
      () => Promise.resolve('inner-after-dispose'),
    )
    assert.equal(delegated, 'inner-after-dispose', 'agent/request-error listener must be removed on disposal')
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('count semantics: every actually intercepted malformed batch counts once, including retries; success and ordinary errors do not', async () => {
  await sleep(50)
  const baseline = readStoredCount()
  const { ctx, fiber } = await mountGuard({ retryDelayMs: 500 })
  try {
    // Three malformed attempts: initial interception plus two retry interceptions.
    const exhausted = await runLoop(ctx, {
      agent: makeAgent('s-count-exhausted'),
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(exhausted.error?.code, EMPTY)
    assert.equal(exhausted.outcome.sourceCalls, 3)
    await waitForCount(baseline + 3)

    // One malformed attempt followed by a successful one: only the first counts.
    const recovered = await runLoop(ctx, {
      agent: makeAgent('s-count-recovered'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-count-ok'),
    })
    assert.equal(recovered.error, undefined)
    await waitForCount(baseline + 4)

    // Successes and ordinary stream outcomes must not change the count.
    const textResult = await runLoop(ctx, {
      agent: makeAgent('s-count-text'),
      signal: new AbortController().signal,
      attempts: () => textChunks('normal answer'),
    })
    assert.equal(textResult.error, undefined)

    const validResult = await runLoop(ctx, {
      agent: makeAgent('s-count-valid-tools'),
      signal: new AbortController().signal,
      attempts: () => toolChunks([{ id: 'call-ok', name: 'lookup', args: '{}' }]),
    })
    assert.equal(validResult.error, undefined)

    const providerErrorAttempt = () => [
      ...toolChunks([{ id: '', name: '', args: '{}' }], { includeFinish: false }),
      { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } },
    ]
    const providerErrorResult = await runLoop(ctx, {
      agent: makeAgent('s-count-provider-error'),
      signal: new AbortController().signal,
      attempts: providerErrorAttempt,
    })
    assert.equal(providerErrorResult.error?.code, 'RATE_LIMIT')

    const truncated = () => [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: '', name: '', argumentsDelta: '{"q"' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]
    const truncatedResult = await runLoop(ctx, {
      agent: makeAgent('s-count-truncated'),
      signal: new AbortController().signal,
      attempts: truncated,
    })
    assert.equal(truncatedResult.error, undefined)

    await sleep(40)
    assert.equal(readStoredCount(), baseline + 4, 'successes, provider errors, and max-tokens must not be counted')
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('blocked count persists across plugin reload and restart contexts, and the stats endpoint returns only the count', async () => {
  await sleep(50)
  const first = await mountGuard({ retryDelayMs: 500 })
  const baseline = readStoredCount()
  try {
    const service = first.ctx.get('toolCallGuard')
    assert.ok(service, 'the toolCallGuard service must be mounted')
    assert.equal(typeof service.stats, 'function')
    const binding = service.typertRemote
    assert.equal(binding.serviceKey, 'toolCallGuard')
    assert.equal(binding.namespace, 'toolCallGuard')
    assert.notEqual(binding.service, undefined)
    assert.deepEqual(await service.stats(), { totalBlocked: baseline })

    const recovered = await runLoop(first.ctx, {
      agent: makeAgent('s-persist-1'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-persist'),
    })
    assert.equal(recovered.error, undefined)
    await waitForCount(baseline + 1)
    assert.deepEqual(await service.stats(), { totalBlocked: baseline + 1 })
  } finally {
    await disposeContext(first.ctx, first.fiber)
  }

  // A fresh plugin instance (reload / process restart) reads the same file.
  const second = await mountGuard({ retryDelayMs: 500 })
  try {
    const service = second.ctx.get('toolCallGuard')
    assert.deepEqual(await service.stats(), { totalBlocked: baseline + 1 })
    const exhausted = await runLoop(second.ctx, {
      agent: makeAgent('s-persist-2'),
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(exhausted.error?.code, EMPTY)
    await waitForCount(baseline + 4)
    assert.deepEqual(await service.stats(), { totalBlocked: baseline + 4 })
  } finally {
    await disposeContext(second.ctx, second.fiber)
  }
})

test('volatile retry settings apply to the running guard without remounting; an invalid live value keeps the last valid configuration', async () => {
  const ctx = new Context()
  const live = { maxRetries: 2, retryDelayMs: 500 }
  const config = {
    maxRetries: { get: () => live.maxRetries },
    retryDelayMs: { get: () => live.retryDelayMs },
  }
  const stats = {
    increments: 0,
    increment() {
      this.increments += 1
      return Promise.resolve(this.increments)
    },
  }
  const guard = installGuard(ctx, config, {
    isAgentLoopRequest,
    LlmError,
    BlockAssembler,
    stats,
    logger: { warn() {}, info() {} },
  })
  try {
    const first = await runLoop(ctx, {
      agent: makeAgent('s-live-1'),
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(first.outcome.sourceCalls, 3)
    assert.equal(stats.increments, 3)

    live.maxRetries = 1
    live.retryDelayMs = 500
    const second = await runLoop(ctx, {
      agent: makeAgent('s-live-2'),
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(second.outcome.sourceCalls, 2, 'lowering maxRetries live must reduce the same-turn retry attempts')
    assert.equal(stats.increments, 5)

    live.retryDelayMs = 900
    const delayStartedAt = performance.now()
    const delayChanged = await runLoop(ctx, {
      agent: makeAgent('s-live-delay'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt === 0 ? malformedOne() : validOne('call-live-delay'),
    })
    const delayElapsed = performance.now() - delayStartedAt
    assert.equal(delayChanged.error, undefined)
    assert.equal(delayChanged.outcome.sourceCalls, 2)
    assert.ok(delayElapsed >= 800, `raising retryDelayMs live must apply on the next retry; observed ${delayElapsed.toFixed(1)} ms`)
    assert.equal(stats.increments, 6)

    live.maxRetries = 2
    live.retryDelayMs = 20000
    const third = await runLoop(ctx, {
      agent: makeAgent('s-live-3'),
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(third.outcome.sourceCalls, 2, 'an invalid live retryDelayMs must keep the last valid limited schedule')
    assert.equal(stats.increments, 8)

    live.maxRetries = 0
    live.retryDelayMs = 500
    const fourth = await runLoop(ctx, {
      agent: makeAgent('s-live-4'),
      signal: new AbortController().signal,
      attempts: () => malformedOne(),
    })
    assert.equal(fourth.outcome.sourceCalls, 1)
    assert.equal(fourth.error?.code, EMPTY)
    assert.equal(stats.increments, 9)
  } finally {
    guard.dispose()
    await ctx.fiber.dispose()
  }
})

test('a throwing or rejecting counter never changes interception behavior', async () => {
  const scenarios = [
    { label: 'throw', maxRetries: 0, expectedAttempts: 1, increment() { throw new Error('counter unavailable') } },
    {
      label: 'reject',
      maxRetries: 1,
      expectedAttempts: 2,
      increment() { return Promise.reject(new Error('disk unavailable')) },
    },
  ]
  for (const scenario of scenarios) {
    const ctx = new Context()
    const guard = installGuard(ctx, { maxRetries: scenario.maxRetries, retryDelayMs: 500 }, {
      isAgentLoopRequest,
      LlmError,
      BlockAssembler,
      stats: { increment: scenario.increment },
      logger: { warn() {}, info() {} },
    })
    try {
      const result = await runLoop(ctx, {
        agent: makeAgent(`s-count-${scenario.label}`),
        signal: new AbortController().signal,
        attempts: () => malformedOne(),
      })
      assert.equal(result.error?.code, EMPTY, scenario.label)
      assert.equal(result.outcome.sourceCalls, scenario.expectedAttempts, scenario.label)
      await sleep(10)
    } finally {
      guard.dispose()
      await ctx.fiber.dispose()
    }
  }
})

/**
 * Real Agent Loop fixture. Every service below is the installed rc.4 implementation;
 * only the model side is a scripted in-process LlmAdapter (no socket, no profile write).
 * This deliberately exercises ReactLoopAgent's own step/retry/turn machinery instead of
 * a hand-written stand-in loop.
 */
class MemorySessionDataService extends SessionDataService {
  async createData(header, options) {
    const log = checkSessionLog(
      header.id, header, options.seed, options.inheritedEventCount, 'detached',
    )
    return new ArraySessionData(log, this)
  }

  async open(id) {
    throw new Error(`real loop tests never reopen session "${id}"`)
  }
}

class ScriptedLlmAdapter extends LlmAdapter {
  constructor(script) {
    super()
    this.script = script
    this.calls = 0
  }

  providerInfo(provider) {
    return { id: provider, name: 'guard-real-loop-test' }
  }

  stream() {
    const attempt = this.calls++
    const chunks = this.script(attempt)
    return (async function* () {
      for (const chunk of chunks) yield chunk
    })()
  }
}

async function mountRealLoopGuard(config) {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  ctx.tools.setRoot(new NativeToolRegistry())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  const guardFiber = ctx.plugin(Guard, config)
  await guardFiber
  return { ctx, guardFiber }
}

function installScriptedModel(ctx, script) {
  const adapter = new ScriptedLlmAdapter(script)
  const dispose = ctx.llm.registerAdapter(['guard-real-loop'], adapter)
  return { adapter, dispose }
}

function realLoopMalformedChunks() {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: '', name: '', argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: '', name: '', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function realLoopValidChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function observeRealLoop(ctx, agent) {
  const events = []
  const frames = []
  const errors = []
  const statuses = []
  const foreignScopeFrames = []
  const disposers = [
    ctx.on('session/event', (session, event) => {
      if (session?.id !== agent.id) return
      if (['turn/start', 'step/start', 'step/end', 'turn/end', 'assistant/message', 'assistant/attempt'].includes(event.type)) {
        events.push({ type: event.type, data: event.data })
      }
    }),
    ctx.on('agent/assistant-stream', function (payload) {
      frames.push({ frame: payload.frame, scope: carrierKeyOf(this) })
    }),
    ctx.on('agent/error', function (payload) {
      errors.push({ error: payload.error, scope: carrierKeyOf(this) })
    }),
    ctx.on('agent/status', (payload) => statuses.push(payload.status)),
  ]
  // A listener owned by an unrelated scope must not receive the agent's scoped events.
  const foreignScope = createScope(ctx, {})
  disposers.push(foreignScope.ctx.on('agent/assistant-stream', () => foreignScopeFrames.push('frame')))
  return {
    events, frames, errors, statuses, foreignScopeFrames,
    async stop() {
      for (const dispose of disposers.splice(0)) dispose()
      await foreignScope.dispose()
    },
  }
}

async function driveRealTurn(agent) {
  agent.followup(createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'exercise the real loop' }],
  }))
  await agent.whenIdle()
}

test('real agent loop: a valid stream is passed through with real scope events and no interception', async () => {
  const { ctx, guardFiber } = await mountRealLoopGuard({ maxRetries: 2, retryDelayMs: 500 })
  let model
  let handle
  let observed
  try {
    const baseline = readStoredCount()
    model = installScriptedModel(ctx, () => realLoopValidChunks('real loop ok'))
    handle = await ctx.agents.create({
      sessionId: 's-real-loop-valid',
      agentOptions: { provider: 'guard-real-loop', model: 'mock' },
    })
    observed = observeRealLoop(ctx, handle.agent)
    await driveRealTurn(handle.agent)

    assert.equal(model.adapter.calls, 1, 'the real loop must issue exactly one model call')
    assert.deepEqual(observed.statuses, ['running', 'idle'])
    const types = observed.events.map((event) => event.type)
    for (const type of ['turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end']) {
      assert.ok(types.includes(type), `the real loop must emit ${type}`)
    }
    assert.deepEqual(observed.events.find((event) => event.type === 'turn/end').data.reason, { kind: 'completed' })
    assert.ok(observed.frames.length > 0, 'the real loop must publish assistant-stream frames')
    for (const frame of observed.frames) {
      assert.equal(frame.scope, handle.agent, 'frames must carry the real agent scope carrier')
    }
    assert.deepEqual(observed.foreignScopeFrames, [], 'an unrelated scope must not observe agent frames')
    assert.equal(observed.errors.length, 0)
    await sleep(20)
    assert.equal(readStoredCount(), baseline, 'a valid turn must not count as an interception')
  } finally {
    await observed?.stop()
    await handle?.dispose()
    await guardFiber.dispose()
    await ctx.fiber.dispose()
  }
})

test('real agent loop: an intercepted malformed attempt retries inside one real step and commits only the recovered message', async () => {
  const { ctx, guardFiber } = await mountRealLoopGuard({ maxRetries: 2, retryDelayMs: 500 })
  let model
  let handle
  let observed
  let stopOutside
  let outsideRequestErrors = 0
  try {
    const baseline = readStoredCount()
    model = installScriptedModel(ctx, (attempt) => attempt === 0
      ? realLoopMalformedChunks()
      : realLoopValidChunks('recovered by guard'))
    stopOutside = ctx.on('agent/request-error', () => { outsideRequestErrors += 1 })
    handle = await ctx.agents.create({
      sessionId: 's-real-loop-recovered',
      agentOptions: { provider: 'guard-real-loop', model: 'mock' },
    })
    observed = observeRealLoop(ctx, handle.agent)
    await driveRealTurn(handle.agent)
    stopOutside()

    assert.equal(model.adapter.calls, 2, 'one malformed attempt plus one recovered attempt')
    assert.equal(outsideRequestErrors, 0, 'the guard must own EMPTY_TOOL_CALL and not delegate it')
    const types = observed.events.map((event) => event.type)
    assert.equal(types.filter((type) => type === 'turn/start').length, 1)
    assert.equal(types.filter((type) => type === 'step/start').length, 1, 'the retry stays inside one real step')
    assert.equal(types.filter((type) => type === 'step/end').length, 1)
    assert.equal(types.filter((type) => type === 'turn/end').length, 1)
    assert.deepEqual(observed.events.find((event) => event.type === 'turn/end').data.reason, { kind: 'completed' })

    const committed = observed.events.filter((event) => event.type === 'assistant/message')
    assert.equal(committed.length, 1, 'only the recovered assistant message is committed')
    assert.deepEqual(committed[0].data.message.content, [{ type: 'text', text: 'recovered by guard' }])
    assert.ok(observed.frames.some((frame) => frame.frame.type === 'start'))
    assert.ok(observed.frames.some((frame) => frame.frame.type === 'end'))
    for (const frame of observed.frames) assert.equal(frame.scope, handle.agent)
    assert.deepEqual(observed.foreignScopeFrames, [])
    assert.equal(observed.errors.length, 0)
    await waitForCount(baseline + 1)
  } finally {
    stopOutside?.()
    await observed?.stop()
    await handle?.dispose()
    await guardFiber.dispose()
    await ctx.fiber.dispose()
  }
})

test('real agent loop: exhausted retries end the turn with the guard error through real agent/error scope events', async () => {
  const { ctx, guardFiber } = await mountRealLoopGuard({ maxRetries: 1, retryDelayMs: 500 })
  let model
  let handle
  let observed
  let stopOutside
  let outsideRequestErrors = 0
  try {
    const baseline = readStoredCount()
    model = installScriptedModel(ctx, () => realLoopMalformedChunks())
    stopOutside = ctx.on('agent/request-error', () => { outsideRequestErrors += 1 })
    handle = await ctx.agents.create({
      sessionId: 's-real-loop-exhausted',
      agentOptions: { provider: 'guard-real-loop', model: 'mock' },
    })
    observed = observeRealLoop(ctx, handle.agent)
    await driveRealTurn(handle.agent)
    stopOutside()

    assert.equal(model.adapter.calls, 2, 'first attempt plus one retry')
    assert.equal(outsideRequestErrors, 0, 'the guard must not delegate its own terminal failure')
    const types = observed.events.map((event) => event.type)
    assert.equal(types.filter((type) => type === 'step/start').length, 1)
    assert.equal(types.filter((type) => type === 'turn/end').length, 1)
    const turnEnd = observed.events.find((event) => event.type === 'turn/end')
    assert.equal(turnEnd.data.reason.kind, 'error')
    assert.equal(turnEnd.data.reason.error.code, EMPTY)
    assert.match(turnEnd.data.reason.error.message, /Tool Call Guard/)
    assert.match(turnEnd.data.reason.error.message, /自动重试 1 次后仍未恢复/)
    assert.equal(types.filter((type) => type === 'assistant/message').length, 0, 'no assistant message may be committed')

    assert.equal(observed.errors.length, 1, 'the real loop emits one agent/error for the failed turn')
    assert.equal(observed.errors[0].error.code, EMPTY)
    assert.equal(observed.errors[0].scope, handle.agent, 'agent/error carries the real agent scope carrier')
    assert.deepEqual(observed.statuses, ['running', 'idle'])
    assert.deepEqual(observed.foreignScopeFrames, [])
    await waitForCount(baseline + 2)
  } finally {
    stopOutside?.()
    await observed?.stop()
    await handle?.dispose()
    await guardFiber.dispose()
    await ctx.fiber.dispose()
  }
})
