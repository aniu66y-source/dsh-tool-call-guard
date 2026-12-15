import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BLOCKED_FAILURE_MESSAGE,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAYS_MS,
  EMPTY_TOOL_CALL_CODE,
  MAX_RETRIES_HARD_LIMIT,
  createBlockedErrorFinish,
  createExhaustedFailure,
  findMalformedToolCalls,
  hasMalformedToolCalls,
  isBlankToolField,
  normalizeConfig,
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
  assert.match(createExhaustedFailure(0).message, /自动重试未启用/)
})

test('default config is the specified bounded two retry schedule', () => {
  const config = normalizeConfig()
  assert.deepEqual(config, { maxRetries: DEFAULT_MAX_RETRIES, retryDelaysMs: [...DEFAULT_RETRY_DELAYS_MS] })
  assert.deepEqual(normalizeConfig({}), { maxRetries: 2, retryDelaysMs: [500, 1500] })
  assert.deepEqual(normalizeConfig({ maxRetries: 0 }), { maxRetries: 0, retryDelaysMs: [500, 1500] })
  assert.deepEqual(normalizeConfig({ maxRetries: 1, retryDelaysMs: [25] }), { maxRetries: 1, retryDelaysMs: [25] })
  assert.deepEqual(normalizeConfig(null), { maxRetries: 2, retryDelaysMs: [500, 1500] })
  assert.equal(Object.isFrozen(config), true)
  assert.equal(Object.isFrozen(config.retryDelaysMs), true)
})

test('config cannot raise the two-retry hard limit or supply malformed schedules', () => {
  assert.equal(MAX_RETRIES_HARD_LIMIT, 2)
  for (const maxRetries of [-1, 3, 1.5, '2', NaN, Infinity]) {
    assert.throws(() => normalizeConfig({ maxRetries }), RangeError, `maxRetries=${String(maxRetries)}`)
  }
  for (const retryDelaysMs of [[], [1, 2, 3], [0, 10], [-1, 10], [1.5, 10], [10], [1, '2'], null]) {
    assert.throws(() => normalizeConfig({ maxRetries: 2, retryDelaysMs }), RangeError, JSON.stringify(retryDelaysMs))
  }
  assert.throws(() => normalizeConfig({ maxRetries: 1, retryDelaysMs: [] }), RangeError)
  assert.throws(() => normalizeConfig({ maxRetries: 2, retryDelaysMs: [50] }), RangeError)
  assert.throws(() => normalizeConfig({ maxRetries: 2, retryDelaysMs: [50, 2_147_483_648] }), RangeError)
  assert.throws(() => normalizeConfig({ retry: 2 }), TypeError)
  assert.throws(() => normalizeConfig([]), TypeError)
  assert.throws(() => normalizeConfig('defaults'), TypeError)
})
