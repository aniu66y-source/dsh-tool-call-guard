import test from 'node:test'
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  LlmError,
  isAgentLoopRequest,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import * as Guard from '../index.js'

const EMPTY = 'EMPTY_TOOL_CALL'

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

test('Config schema resolves the bounded defaults and rejects values outside the hard limit', () => {
  const defaults = Guard.Config({})
  assert.equal(defaults.maxRetries, 2)
  assert.deepEqual(defaults.retryDelaysMs, [500, 1500])
  const custom = Guard.Config({ maxRetries: 1, retryDelaysMs: [12] })
  assert.equal(custom.maxRetries, 1)
  assert.deepEqual(custom.retryDelaysMs, [12])
  assert.throws(() => Guard.Config({ maxRetries: 3 }))
  assert.throws(() => Guard.Config({ retryDelaysMs: [0, 1] }))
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
      const { ctx, fiber } = await mountGuard({ retryDelaysMs: [1, 1] })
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
    const { ctx, fiber } = await mountGuard({ retryDelaysMs: [5, 5] })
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
    const { ctx, fiber } = await mountGuard({ retryDelaysMs: [5, 5] })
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

test('default retry schedule actually waits about 500 ms followed by 1500 ms', async () => {
  const { ctx, fiber } = await mountGuard({})
  try {
    const startedAt = performance.now()
    const result = await runLoop(ctx, {
      agent: makeAgent('s-default-delay'),
      signal: new AbortController().signal,
      attempts: (attempt) => attempt < 2 ? malformedOne() : validOne('call-after-default-delays'),
    })
    const elapsed = performance.now() - startedAt
    assert.equal(result.error, undefined)
    assert.equal(result.outcome.sourceCalls, 3)
    assert.equal(result.outcome.committed.length, 1)
    assert.ok(elapsed >= 1950, `expected at least ~2000 ms total retry delay, observed ${elapsed.toFixed(1)} ms`)
    assert.ok(elapsed < 4500, `retry schedule took unexpectedly long: ${elapsed.toFixed(1)} ms`)
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('A11: cancellation in the retry wait terminates promptly, clears state, and a later turn gets a fresh budget', async () => {
  const { ctx, fiber } = await mountGuard({ retryDelaysMs: [200, 200] })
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
        { retryDelaysMs: [1, 1] },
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
  const { ctx, fiber } = await mountGuard({ retryDelaysMs: [15, 15] })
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
  const { ctx, fiber } = await mountGuard({ maxRetries: 1, retryDelaysMs: [5] })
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
  const { ctx, fiber } = await mountGuard({ retryDelaysMs: [5, 5] })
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
    assert.equal(second.outcome.sourceCalls, 3, 'success must have cleared retry usage before the next turn')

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
    assert.equal(afterTurnEnd.outcome.sourceCalls, 3, 'turn/end must have cleared pending retry usage')
  } finally {
    await disposeContext(ctx, fiber)
  }
})

test('plugin disposal aborts and clears an active retry wait and removes both hooks', async () => {
  const { ctx, fiber } = await mountGuard({ retryDelaysMs: [5000, 5000] })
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
