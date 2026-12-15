/**
 * Pure Tool Call Guard policy: malformed-batch detection, synthetic failure
 * construction, user-facing exhaustion text, and configuration normalization.
 *
 * This module intentionally has no DSH runtime imports so its rules can be
 * tested with plain Node.js. The Host entry supplies the installed runtime's
 * authoritative BlockAssembler and LlmError implementations.
 */

/** Custom failure code carried by guard-generated terminal errors. */
export const EMPTY_TOOL_CALL_CODE = 'EMPTY_TOOL_CALL'

/** Hard upper bound accepted by configuration. The shipped default is this limit. */
export const MAX_RETRIES_HARD_LIMIT = 2

/** Default number of automatic retries for one session + agent + turn + step. */
export const DEFAULT_MAX_RETRIES = 2

/** Default retry schedule: first wait 500 ms, then 1500 ms. */
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([500, 1500])

/** Largest positive delay representable by Node.js timers. */
export const MAX_RETRY_DELAY_MS = 2_147_483_647

/** Failure payload used for a single blocked batch before the retry hook runs. */
export const BLOCKED_FAILURE_MESSAGE = 'Tool Call Guard 已拦截畸形的工具调用（工具 id 或 name 为空），'
  + '该批工具调用未写入会话历史；自动恢复未能完成。'

const CONFIG_KEYS = Object.freeze(['maxRetries', 'retryDelaysMs'])

/**
 * Whether a tool-call id or name is unusable. Missing, non-string, empty, and
 * whitespace-only values are all malformed for the two identity fields.
 * @param {unknown} value - candidate tool-call id or name.
 * @returns {boolean} true when the value is missing, non-string, or blank.
 */
export function isBlankToolField(value) {
  return typeof value !== 'string' || value.trim().length === 0
}

/**
 * Find malformed tool-call blocks in the final assembled batch. Non-tool
 * blocks are ignored, and tool names are never checked against a registry;
 * argument JSON is left to the native pipeline.
 * @param {readonly {type?: string, id?: unknown, name?: unknown}[]} blocks - assembled final blocks.
 * @returns {{position: number, missingId: boolean, missingName: boolean}[]} malformed findings, empty when safe.
 */
export function findMalformedToolCalls(blocks) {
  if (!Array.isArray(blocks)) throw new TypeError('blocks must be an array')
  const findings = []
  for (let position = 0; position < blocks.length; position += 1) {
    const block = blocks[position]
    if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue
    const missingId = isBlankToolField(block.id)
    const missingName = isBlankToolField(block.name)
    if (missingId || missingName) findings.push({ position, missingId, missingName })
  }
  return findings
}

/**
 * Whether an assembled batch contains any malformed tool call. A true result
 * rejects the entire batch, including valid siblings and non-tool blocks.
 * @param {readonly {type?: string, id?: unknown, name?: unknown}[]} blocks - assembled final blocks.
 * @returns {boolean} true when the batch must be blocked.
 */
export function hasMalformedToolCalls(blocks) {
  return findMalformedToolCalls(blocks).length > 0
}

/**
 * Build the terminal error finish that replaces a malformed successful finish.
 * @param {string} [message] - diagnostic failure message.
 * @returns {{type: 'finish', reason: {kind: 'error', failure: {message: string, code: string}}}} synthetic finish chunk.
 */
export function createBlockedErrorFinish(message = BLOCKED_FAILURE_MESSAGE) {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: { message, code: EMPTY_TOOL_CALL_CODE },
    },
  }
}

/**
 * Build the user-facing failure used when the bounded retry budget is spent
 * and the next malformed batch is rejected in the stream layer.
 * @param {number} maxRetries - retries allowed for this configuration.
 * @returns {{message: string, code: string}} serializable LlmFailure-shaped facts.
 */
export function createExhaustedFailure(maxRetries) {
  const message = maxRetries === 0
    ? 'Tool Call Guard 已拦截畸形的工具调用（工具 id 或 name 为空），自动重试未启用。请重新发送或调整输入。'
    : `Tool Call Guard 已拦截畸形的工具调用（工具 id 或 name 为空），自动重试 ${maxRetries} 次后仍未恢复。`
      + '请重新发送，或调整模型输出后继续。'
  return { message, code: EMPTY_TOOL_CALL_CODE }
}

/**
 * Validate and detach plugin configuration. Values are intentionally bounded:
 * at most two retries, a non-empty schedule of one or two positive integer
 * delays, and enough delay entries for the configured retry count.
 * @param {unknown} [raw] - untrusted row config or already schema-resolved config.
 * @returns {{readonly maxRetries: number, readonly retryDelaysMs: readonly number[]}} normalized detached config.
 */
export function normalizeConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('tool-call-guard: config must be an object')
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.includes(key)) {
      throw new TypeError(`tool-call-guard: unknown config key \"${key}\"`)
    }
  }

  const maxRetries = raw.maxRetries ?? DEFAULT_MAX_RETRIES
  if (
    !Number.isInteger(maxRetries)
    || maxRetries < 0
    || maxRetries > MAX_RETRIES_HARD_LIMIT
  ) {
    throw new RangeError(
      `tool-call-guard: maxRetries must be an integer from 0 through ${MAX_RETRIES_HARD_LIMIT}`,
    )
  }

  const rawDelays = raw.retryDelaysMs === undefined ? DEFAULT_RETRY_DELAYS_MS : raw.retryDelaysMs
  if (!Array.isArray(rawDelays) || rawDelays.length < 1 || rawDelays.length > MAX_RETRIES_HARD_LIMIT) {
    throw new RangeError(
      `tool-call-guard: retryDelaysMs must be an array containing 1 through ${MAX_RETRIES_HARD_LIMIT} delays`,
    )
  }
  const retryDelaysMs = rawDelays.map((delay, index) => {
    if (!Number.isInteger(delay) || delay < 1 || delay > MAX_RETRY_DELAY_MS) {
      throw new RangeError(
        `tool-call-guard: retryDelaysMs[${index}] must be a positive integer no greater than ${MAX_RETRY_DELAY_MS}`,
      )
    }
    return delay
  })
  if (retryDelaysMs.length < maxRetries) {
    throw new RangeError(
      `tool-call-guard: retryDelaysMs needs at least ${maxRetries} entries when maxRetries is ${maxRetries}`,
    )
  }

  return Object.freeze({
    maxRetries,
    retryDelaysMs: Object.freeze(retryDelaysMs),
  })
}
