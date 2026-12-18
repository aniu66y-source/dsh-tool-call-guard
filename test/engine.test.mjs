import test from 'node:test'
import assert from 'node:assert/strict'

import { installGuard } from '../src/engine.js'
import { EMPTY_TOOL_CALL_CODE, createExhaustedFailure } from '../src/policy.js'

/**
 * Minimal faithful subset of @deepseek-ai/dsh-llm 0.3.0-rc.4 BlockAssembler.
 * The important rc.4 behavior is that a tool-call-delta overwrites the
 * partial id on every delta and `assemble()` synthesizes `call-<index>` when
 * that id is nullish. The guard must therefore use the raw deltas as evidence.
 */
class Rc4BlockAssembler {
  constructor() {
    this.partials = new Map()
    this.order = []
    this._finish = undefined
  }

  ensure(index, blockType) {
    let partial = this.partials.get(index)
    if (partial === undefined) {
      partial = { blockType, text: '', toolCallArguments: '' }
      this.partials.set(index, partial)
      this.order.push(index)
    }
    return partial
  }

  push(chunk) {
    switch (chunk.type) {
      case 'block-start':
        if (!this.partials.has(chunk.index)) {
          this.order.push(chunk.index)
          this.partials.set(chunk.index, {
            blockType: chunk.blockType,
            text: '',
            toolCallArguments: '',
          })
        }
        return
      case 'text-delta':
      case 'reasoning-delta': {
        const partial = this.ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning')
        if (partial.block) return
        partial.text += chunk.text
        return
      }
      case 'tool-call-delta': {
        const partial = this.ensure(chunk.index, 'tool-call')
        if (partial.block) return
        partial.toolCallId = chunk.id
        if (chunk.name) partial.toolCallName = chunk.name
        partial.toolCallArguments += chunk.argumentsDelta
        return
      }
      case 'block-end': {
        const partial = this.ensure(chunk.index, chunk.block.type)
        if (partial.block) return
        partial.block = chunk.block
        return
      }
      case 'finish':
        this._finish = chunk.reason
        return
      default:
        throw new Error(`unsupported stub chunk ${chunk.type}`)
    }
  }

  assemble(partial, index) {
    if (partial.block) return partial.block
    switch (partial.blockType) {
      case 'text': return { type: 'text', text: partial.text }
      case 'reasoning': return { type: 'reasoning', text: partial.text }
      case 'tool-call': return {
        type: 'tool-call',
        id: partial.toolCallId ?? `call-${index}`,
        name: partial.toolCallName ?? '',
        arguments: partial.toolCallArguments,
      }
      default: throw new Error(`cannot assemble ${partial.blockType}`)
    }
  }

  blocks() {
    const all = this.order.map((index) => this.assemble(this.partials.get(index), index))
    if (this.finish.kind === 'max-tokens') return all.filter((block) => block.type !== 'tool-call')
    return all
  }

  get finish() {
    return this._finish ?? { kind: 'stop' }
  }
}

class FakeLlmError extends Error {
  constructor(failure) {
    super(failure.message)
    this.name = 'LlmError'
    this.code = failure.code
    this.failure = failure
  }

  static fromFailure(failure) {
    return new FakeLlmError(failure)
  }
}

function missingIdChunks() {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, name: 'lookup', argumentsDelta: '{"q"' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: '1}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function makeHarness(config = {}, options = {}) {
  const listeners = new Map()
  const logs = []
  let blocked = 0
  const throwingLogger = options.logger === 'throw'
  const logger = throwingLogger
    ? { warn() { throw new Error('logger down') }, info() { throw new Error('logger down') }, error() { throw new Error('logger down') } }
    : {
        warn(...args) { logs.push(['warn', ...args]) },
        info(...args) { logs.push(['info', ...args]) },
        error(...args) { logs.push(['error', ...args]) },
      }
  const ctx = {
    logger,
    on(name, handler) {
      let list = listeners.get(name)
      if (list === undefined) listeners.set(name, list = [])
      list.push(handler)
      return () => {
        const at = list.indexOf(handler)
        if (at !== -1) list.splice(at, 1)
      }
    },
    effect(cleanup) { return cleanup() },
  }
  const deps = {
    isAgentLoopRequest: (request) => request?.loop === true,
    LlmError: FakeLlmError,
    BlockAssembler: Rc4BlockAssembler,
  }
  if (options.stats !== false) {
    deps.stats = {
      increment() {
        if (options.stats === 'throw') throw new Error('counter down')
        blocked += 1
        return undefined
      },
    }
  }
  const guard = installGuard(ctx, config, deps)
  const handlers = (name) => listeners.get(name) ?? []

  return {
    ctx,
    guard,
    logs,
    get blocked() { return blocked },
    handlers,
    async stream(request, chunks, sourceOverride) {
      const source = sourceOverride ?? (async function* () {
        for (const chunk of chunks) yield chunk
      })()
      const output = []
      for await (const chunk of handlers('llm/stream')[0](request, () => source)) output.push(chunk)
      return output
    },
    requestError(payload) {
      return handlers('agent/request-error')[0](payload, async () => 'default')
    },
    sessionEvent(session, event) {
      for (const handler of handlers('session/event')) handler(session, event)
    },
  }
}

function requestErrorPayload(sessionId = 's-1', signal) {
  return {
    agent: { session: { id: sessionId } },
    turn: 1,
    step: 1,
    failure: { code: EMPTY_TOOL_CALL_CODE, message: 'blocked' },
    signal: signal ?? new AbortController().signal,
  }
}

test('normal tool call passes through unchanged with no synthetic finish or blocked count', async () => {
  const h = makeHarness({ maxRetries: 1, retryDelayMs: 500 })
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call-ok', name: 'lookup', argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-ok', name: 'lookup', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  const output = await h.stream({ sessionId: 's-normal', loop: true }, chunks)
  assert.deepEqual(output, chunks)
  assert.equal(h.blocked, 0)
  assert.equal(h.logs.length, 0)
  assert.equal(h.guard.activeStateCount(), 0)
})

test('rc.4 synthesized id does not hide a delta that never supplied an id', async () => {
  const h = makeHarness({ maxRetries: 1, retryDelayMs: 500 })
  const chunks = missingIdChunks()
  const output = await h.stream({ sessionId: 's-synth', loop: true }, chunks)

  assert.deepEqual(output.slice(0, -1), chunks.slice(0, -1), 'original deltas stay visible')
  assert.equal(output.at(-1).type, 'finish')
  assert.equal(output.at(-1).reason.kind, 'error')
  assert.equal(output.at(-1).reason.failure.code, EMPTY_TOOL_CALL_CODE)
  assert.notDeepEqual(output.at(-1), chunks.at(-1), 'the successful finish must not survive')
  assert.equal(h.blocked, 1)
  assert.equal(
    h.logs.some((entry) => entry.join(' ').includes('delta#0:id') && entry.join(' ').includes('undefined')),
    true,
    'the log must retain the original blank id instead of the synthesized call-0',
  )
})

test('legal continuation deltas and a complete block are not blocked', async () => {
  const h = makeHarness({ maxRetries: 1, retryDelayMs: 500 })
  const continuation = [
    { type: 'tool-call-delta', index: 0, id: 'call-real', name: 'lookup', argumentsDelta: '{' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: '"q":1' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: '}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  assert.deepEqual(await h.stream({ sessionId: 's-continue', loop: true }, continuation), continuation)

  const completeBlock = [
    { type: 'tool-call-delta', index: 0, argumentsDelta: '{' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-full', name: 'lookup', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  assert.deepEqual(await h.stream({ sessionId: 's-complete', loop: true }, completeBlock), completeBlock)
  assert.equal(h.blocked, 0)
})

test('error, aborted, and max-tokens finishes keep native semantics untouched', async () => {
  const h = makeHarness({ maxRetries: 2, retryDelayMs: 500 })
  const blank = missingIdChunks().slice(0, -1)
  const cases = [
    [...blank, { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT' } } }],
    [...blank, { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } } }],
    [...blank, { type: 'finish', reason: { kind: 'max-tokens' } }],
  ]
  for (const [index, chunks] of cases.entries()) {
    assert.deepEqual(
      await h.stream({ sessionId: `s-native-${index}`, loop: true }, chunks),
      chunks,
      `case ${index} must pass through unchanged`,
    )
  }
  assert.equal(h.blocked, 0)
})

test('a non-agent-loop request is not guarded', async () => {
  const h = makeHarness()
  const chunks = missingIdChunks()
  assert.deepEqual(await h.stream({ sessionId: 's-plain', loop: false }, chunks), chunks)
  assert.equal(h.blocked, 0)
})

test('a bounded retry recovers when the retried step is valid', async () => {
  const h = makeHarness({ maxRetries: 1, retryDelayMs: 500 })
  const request = { sessionId: 's-retry', loop: true }

  const first = await h.stream(request, missingIdChunks())
  assert.equal(first.at(-1).reason.failure.code, EMPTY_TOOL_CALL_CODE)

  assert.deepEqual(await h.requestError(requestErrorPayload('s-retry')), { kind: 'retry' })

  const valid = [
    { type: 'tool-call-delta', index: 0, id: 'call-fixed', name: 'lookup', argumentsDelta: '{}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  assert.deepEqual(await h.stream(request, valid), valid)
  assert.equal(h.blocked, 1)
  assert.equal(h.guard.activeStateCount(), 0)
})

test('retry exhaustion throws from the stream with the exhausted wording', async () => {
  const h = makeHarness({ maxRetries: 1, retryDelayMs: 500 })
  const request = { sessionId: 's-exhaust', loop: true }

  const first = await h.stream(request, missingIdChunks())
  assert.equal(first.at(-1).reason.failure.code, EMPTY_TOOL_CALL_CODE)
  assert.deepEqual(await h.requestError(requestErrorPayload('s-exhaust')), { kind: 'retry' })

  await assert.rejects(
    h.stream(request, missingIdChunks()),
    (error) => error instanceof FakeLlmError
      && error.code === EMPTY_TOOL_CALL_CODE
      && error.message === createExhaustedFailure(1).message,
  )
  assert.equal(h.blocked, 2)
  assert.equal(h.guard.activeStateCount(), 0)

})

test('zero retries use the unified exhausted wording and schedule no retry', async () => {
  const h = makeHarness({ maxRetries: 0 })
  const output = await h.stream({ sessionId: 's-zero', loop: true }, missingIdChunks())
  assert.equal(output.at(-1).reason.failure.code, EMPTY_TOOL_CALL_CODE)
  assert.equal(output.at(-1).reason.failure.message, createExhaustedFailure(0).message)
  assert.equal(h.blocked, 1)
  assert.equal(await h.requestError(requestErrorPayload('s-zero')), undefined)
  assert.equal(h.guard.activeStateCount(), 0)
})

test('a stream source error propagates without being swallowed', async () => {
  const h = makeHarness()
  async function* broken() {
    yield { type: 'text-delta', index: 0, text: 'hello' }
    throw new Error('source exploded')
  }
  await assert.rejects(
    h.stream({ sessionId: 's-broken', loop: true }, [], broken()),
    /source exploded/,
  )
  assert.equal(h.blocked, 0)
})

test('observer failures cannot change an interception decision', async () => {
  const loud = makeHarness({ maxRetries: 0 }, { logger: 'throw', stats: 'throw' })
  const output = await loud.stream({ sessionId: 's-loud', loop: true }, missingIdChunks())
  assert.equal(output.at(-1).reason.failure.code, EMPTY_TOOL_CALL_CODE)
  assert.equal(output.at(-1).reason.failure.message, createExhaustedFailure(0).message)
})

test('interception logs cap identity evidence and never expose text or arguments', async () => {
  const h = makeHarness({ maxRetries: 0 })
  const chunks = [
    { type: 'text-delta', index: 0, text: 'SECRET_USER_TEXT' },
    { type: 'tool-call-delta', index: 1, id: ' '.repeat(400), name: 'lookup', argumentsDelta: '{"password":"SECRET_ARG"}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  const output = await h.stream({ sessionId: 's-privacy', loop: true }, chunks)
  assert.equal(output.at(-1).reason.failure.code, EMPTY_TOOL_CALL_CODE)
  const logText = h.logs.map((entry) => entry.join(' ')).join('\n')
  assert.equal(logText.includes('SECRET_USER_TEXT'), false)
  assert.equal(logText.includes('SECRET_ARG'), false)
  assert.equal(logText.includes(' '.repeat(400)), false)
  assert.equal(logText.includes('…'), true)
  assert.ok(logText.length < 500)
})

test('install validates dependencies and startup configuration', () => {
  const ctx = { on() {}, effect() { return () => {} } }
  const deps = {
    isAgentLoopRequest: () => true,
    LlmError: FakeLlmError,
    BlockAssembler: Rc4BlockAssembler,
  }
  assert.throws(() => installGuard(ctx, {}, { ...deps, isAgentLoopRequest: undefined }), TypeError)
  assert.throws(() => installGuard(ctx, {}, { ...deps, LlmError: class {} }), TypeError)
  assert.throws(() => installGuard(ctx, {}, { ...deps, BlockAssembler: undefined }), TypeError)
  assert.throws(() => installGuard(ctx, { maxRetries: 6 }, deps), RangeError)
  assert.throws(() => installGuard(ctx, { retryDelayMs: 100 }, deps), RangeError)
})
