import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BLOCKED_FAILURE_MESSAGE,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_STATS_REFRESH,
  EMPTY_TOOL_CALL_CODE,
  LEGACY_RETRY_DELAYS_KEY,
  MAX_RETRIES_HARD_LIMIT,
  MAX_RETRY_DELAY_MS,
  MIN_RETRY_DELAY_MS,
  STATS_REFRESH_KEY,
  STATS_REFRESH_MODES,
  createBlockedErrorFinish,
  createExhaustedFailure,
  findMalformedToolCalls,
  hasMalformedToolCalls,
  isBlankToolField,
  normalizeConfig,
  normalizeStatsRefresh,
} from '../src/policy.js'

test('blank identity recognition covers missing, non-string, empty, and whitespace-only values', () => {
  for (const value of [undefined, null, '', ' ', '\t', '\n\r', ' \t\n ', 42, {}, []]) {
    assert.equal(isBlankToolField(value), true, `expected blank: ${JSON.stringify(value)}`)
  }
  for (const value of ['a', ' tool', 'tool ', '0', '名字']) {
    assert.equal(isBlankToolField(value), false, `expected non-blank: ${JSON.stringify(value)}`)
  }
})

test('non-tool blocks and valid idle batches produce no findings', () => {
  const blocks = [
    { type: 'text', text: 'hello' },
    { type: 'reasoning', text: 'thinking' },
    { type: 'image', attachment: { id: 'image-1' } },
  ]
  assert.deepEqual(findMalformedToolCalls(blocks), [])
  assert.equal(hasMalformedToolCalls(blocks), false)
  assert.deepEqual(findMalformedToolCalls([]), [])
})

test('valid parallel calls, legal empty arguments, and unknown names pass policy', () => {
  const blocks = [
    { type: 'tool-call', id: 'call-a', name: 'lookup', arguments: '{}' },
    { type: 'tool-call', id: 'call-b', name: 'not_registered_here', arguments: '{not-json' },
    { type: 'tool-call', id: 'call-c', name: 'browser', arguments: '[]' },
  ]
  assert.deepEqual(findMalformedToolCalls(blocks), [])
  assert.equal(hasMalformedToolCalls(blocks), false)
})

test('empty or whitespace id/name is reported at its final batch position', () => {
  const blocks = [
    { type: 'text', text: 'before' },
    { type: 'tool-call', id: '', name: 'lookup', arguments: '{}' },
    { type: 'tool-call', id: 'call-ok', name: '  \t', arguments: '{}' },
    { type: 'tool-call', id: 'call-ok-2', name: 'lookup', arguments: '{}' },
  ]
  assert.deepEqual(findMalformedToolCalls(blocks), [
    { position: 1, missingId: true, missingName: false },
    { position: 2, missingId: false, missingName: true },
  ])
  assert.equal(hasMalformedToolCalls(blocks), true)
})

test('missing id and missing name fields are treated as malformed', () => {
  assert.deepEqual(findMalformedToolCalls([
    { type: 'tool-call', name: 'lookup', arguments: '{}' },
    { type: 'tool-call', id: 'call-without-name', arguments: '{}' },
  ]), [
    { position: 0, missingId: true, missingName: false },
    { position: 1, missingId: false, missingName: true },
  ])
})

test('a mixed batch reports both valid and malformed contexts without modifying blocks', () => {
  const blocks = [
    { type: 'tool-call', id: 'call-1', name: 'lookup', arguments: '{}' },
    { type: 'tool-call', id: '  ', name: 'lookup', arguments: '{}' },
    { type: 'text', text: 'ignored' },
  ]
  const snapshot = structuredClone(blocks)
  const findings = findMalformedToolCalls(blocks)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].position, 1)
  assert.deepEqual(blocks, snapshot)
})

test('policy rejects a non-array assembled block list', () => {
  assert.throws(() => findMalformedToolCalls(undefined), TypeError)
  assert.throws(() => findMalformedToolCalls({}), TypeError)
})

test('synthetic finish uses the custom EMPTY_TOOL_CALL error code and friendly message', () => {
  const finish = createBlockedErrorFinish()
  assert.deepEqual(finish, {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: { message: BLOCKED_FAILURE_MESSAGE, code: EMPTY_TOOL_CALL_CODE },
    },
  })
  assert.equal(EMPTY_TOOL_CALL_CODE, 'EMPTY_TOOL_CALL')
  assert.match(finish.reason.failure.message, /Tool Call Guard/)
  assert.match(finish.reason.failure.message, /已拦截/)
  assert.match(finish.reason.failure.message, /未写入会话历史/)
  assert.deepEqual(createBlockedErrorFinish('custom blocked message').reason.failure, {
    message: 'custom blocked message',
    code: EMPTY_TOOL_CALL_CODE,
  })
})

test('exhaustion failure explains the blocked batch and bounded retry result', () => {
  const failure = createExhaustedFailure(2)
  assert.equal(failure.code, EMPTY_TOOL_CALL_CODE)
  assert.match(failure.message, /已拦截畸形的工具调用/)
  assert.match(failure.message, /自动重试 2 次后仍未恢复/)
  assert.match(createExhaustedFailure(5).message, /自动重试 5 次后仍未恢复/)
  assert.match(createExhaustedFailure(0).message, /自动重试未启用/)
})

test('default config is two retries with one uniform 1000 ms delay', () => {
  const config = normalizeConfig()
  assert.deepEqual(config, { maxRetries: DEFAULT_MAX_RETRIES, retryDelayMs: DEFAULT_RETRY_DELAY_MS })
  assert.equal(DEFAULT_RETRY_DELAY_MS, 1000)
  assert.deepEqual(normalizeConfig({}), { maxRetries: 2, retryDelayMs: 1000 })
  assert.deepEqual(normalizeConfig(null), { maxRetries: 2, retryDelayMs: 1000 })
  assert.deepEqual(normalizeConfig({ maxRetries: 0 }), { maxRetries: 0, retryDelayMs: 1000 })
  assert.deepEqual(normalizeConfig({ maxRetries: 1, retryDelayMs: 750 }), { maxRetries: 1, retryDelayMs: 750 })
  assert.deepEqual(normalizeConfig({ maxRetries: 5, retryDelayMs: 10000 }), { maxRetries: 5, retryDelayMs: 10000 })
  assert.deepEqual(normalizeConfig({ maxRetries: 5, retryDelayMs: 500 }), { maxRetries: 5, retryDelayMs: 500 })
  assert.equal(Object.isFrozen(config), true)
})

test('config bounds: retries 0 through 5 and delay 500 through 10000 integers', () => {
  assert.equal(MAX_RETRIES_HARD_LIMIT, 5)
  assert.equal(MIN_RETRY_DELAY_MS, 500)
  assert.equal(MAX_RETRY_DELAY_MS, 10000)
  for (const maxRetries of [-1, 6, 1.5, '2', NaN, Infinity, null]) {
    assert.throws(() => normalizeConfig({ maxRetries }), RangeError, `maxRetries=${String(maxRetries)}`)
  }
  for (const maxRetries of [0, 1, 2, 3, 4, 5]) {
    assert.equal(normalizeConfig({ maxRetries }).maxRetries, maxRetries)
  }
  for (const retryDelayMs of [499, 10001, 500.5, '600', NaN, Infinity, -500]) {
    assert.throws(() => normalizeConfig({ retryDelayMs }), RangeError, `retryDelayMs=${String(retryDelayMs)}`)
  }
  for (const retryDelayMs of [500, 501, 9999, 10000]) {
    assert.equal(normalizeConfig({ retryDelayMs }).retryDelayMs, retryDelayMs)
  }
  assert.throws(() => normalizeConfig({ retry: 2 }), TypeError)
  assert.throws(() => normalizeConfig([]), TypeError)
  assert.throws(() => normalizeConfig('defaults'), TypeError)
})

test('legacy retryDelaysMs array maps its clipped first entry when the new single value is absent', () => {
  const delay = (retryDelaysMs) => normalizeConfig({ [LEGACY_RETRY_DELAYS_KEY]: retryDelaysMs }).retryDelayMs
  assert.equal(delay([1500, 3000]), 1500)
  assert.equal(delay([500, 1500]), 500)
  assert.equal(delay([10000, 1]), 10000)
  assert.equal(delay([1, 1500]), 500, 'below-range legacy first delay is raised to the new minimum')
  assert.equal(delay([20000, 1000]), 10000, 'above-range legacy first delay is capped at the new maximum')
  assert.equal(delay([750.6, 1000]), 751, 'non-integer legacy first delay is rounded')
  for (const unusable of [[], ['700'], [null], [undefined], [NaN], [Infinity], null, '700', { 0: 700 }]) {
    assert.equal(delay(unusable), 1000, `unusable legacy value ${JSON.stringify(unusable)} falls back to the default`)
  }
  assert.equal(normalizeConfig({ maxRetries: 5, [LEGACY_RETRY_DELAYS_KEY]: [2000] }).maxRetries, 5)
})

test('new single retryDelayMs wins over a legacy array and keeps its own validation', () => {
  assert.equal(normalizeConfig({ retryDelayMs: 700, [LEGACY_RETRY_DELAYS_KEY]: [1500] }).retryDelayMs, 700)
  assert.equal(normalizeConfig({ retryDelayMs: 500, [LEGACY_RETRY_DELAYS_KEY]: [2000, 3000] }).retryDelayMs, 500)
  assert.equal(normalizeConfig({ retryDelayMs: 10000, [LEGACY_RETRY_DELAYS_KEY]: [1] }).retryDelayMs, 10000)
  assert.throws(
    () => normalizeConfig({ retryDelayMs: 400, [LEGACY_RETRY_DELAYS_KEY]: [1500] }),
    RangeError,
    'an invalid explicit single value must not silently fall back to the legacy array',
  )
})

test('a cleared retryDelayMs (null) behaves like an absent value and falls back to legacy or the default', () => {
  assert.deepEqual(normalizeConfig({ retryDelayMs: null }), { maxRetries: 2, retryDelayMs: 1000 })
  assert.deepEqual(
    normalizeConfig({ retryDelayMs: null, [LEGACY_RETRY_DELAYS_KEY]: [1500, 3000] }),
    { maxRetries: 2, retryDelayMs: 1500 },
  )
  assert.throws(() => normalizeConfig({ retryDelayMs: 0, [LEGACY_RETRY_DELAYS_KEY]: [1500] }), RangeError)
})

test('statsRefresh validates the three display-only modes and defaults to every interception', () => {
  assert.equal(STATS_REFRESH_KEY, 'statsRefresh')
  assert.equal(DEFAULT_STATS_REFRESH, 'eachBlock')
  assert.deepEqual([...STATS_REFRESH_MODES], ['eachBlock', 'every5m', 'off'])
  assert.equal(normalizeStatsRefresh(undefined), 'eachBlock')
  for (const mode of STATS_REFRESH_MODES) assert.equal(normalizeStatsRefresh(mode), mode)
  for (const invalid of ['', 'block', 'eachblock', '5m', 'EVERY5M', 'off ', null, 0, false, {}, []]) {
    assert.throws(() => normalizeStatsRefresh(invalid), RangeError, `statsRefresh=${JSON.stringify(invalid)}`)
  }
})

test('retry normalization accepts a valid statsRefresh without changing the retry policy and rejects an invalid mode', () => {
  assert.deepEqual(
    normalizeConfig({ maxRetries: 1, retryDelayMs: 700, statsRefresh: 'off' }),
    { maxRetries: 1, retryDelayMs: 700 },
  )
  assert.deepEqual(normalizeConfig({ statsRefresh: 'every5m' }), { maxRetries: 2, retryDelayMs: 1000 })
  assert.throws(() => normalizeConfig({ statsRefresh: 'never' }), RangeError)
})
