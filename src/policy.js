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

/** Hard upper bound accepted for automatic retries per step. */
export const MAX_RETRIES_HARD_LIMIT = 5

/** Default number of automatic retries for one session + agent + turn + step. */
export const DEFAULT_MAX_RETRIES = 2

/** Default wait before every automatic retry, in milliseconds. */
export const DEFAULT_RETRY_DELAY_MS = 1000

/** Smallest wait accepted for an automatic retry, in milliseconds. */
export const MIN_RETRY_DELAY_MS = 500

/** Largest wait accepted for an automatic retry, in milliseconds. */
export const MAX_RETRY_DELAY_MS = 10_000

/** Legacy array field kept for reading older profile configurations. */
export const LEGACY_RETRY_DELAYS_KEY = 'retryDelaysMs'

/** Plugin page display-refresh setting key; it never participates in counting. */
export const STATS_REFRESH_KEY = 'statsRefresh'

/** Default display refresh: refresh the shown count as soon as a batch is intercepted. */
export const DEFAULT_STATS_REFRESH = 'eachBlock'

/** Accepted display refresh modes: on every interception, every five minutes, or manual only. */
export const STATS_REFRESH_MODES = Object.freeze(['eachBlock', 'every5m', 'off'])

/** Failure payload used for a single blocked batch before the retry hook runs. */
export const BLOCKED_FAILURE_MESSAGE = 'Tool Call Guard 已拦截畸形的工具调用（工具 id 或 name 为空），'
  + '该批工具调用未写入会话历史；自动恢复未能完成。'

const CONFIG_KEYS = Object.freeze([
  'maxRetries',
  'retryDelayMs',
  LEGACY_RETRY_DELAYS_KEY,
  STATS_REFRESH_KEY,
])

/**
 * Validate the display-only refresh setting. It is persisted with the row
 * config and read by the Client; the Host counts interceptions regardless of
 * this value, so an invalid mode is rejected rather than silently applied.
 * @param {unknown} value - candidate refresh mode.
 * @returns {'eachBlock' | 'every5m' | 'off'} the validated mode (default when absent).
 */
export function normalizeStatsRefresh(value) {
  if (value === undefined) return DEFAULT_STATS_REFRESH
  if (typeof value !== 'string' || !STATS_REFRESH_MODES.includes(value)) {
    throw new RangeError(
      `tool-call-guard: statsRefresh must be one of ${STATS_REFRESH_MODES.join(', ')}`,
    )
  }
  return value
}

/**
 * Read the first delay of an older `retryDelaysMs` array, safely clipped to
 * the current single-value range. A missing, empty, or unusable array falls
 * back to the default so stale row configuration can never break guarding.
 * @param {unknown} value - legacy array candidate.
 * @returns {number} an integer delay between MIN_RETRY_DELAY_MS and MAX_RETRY_DELAY_MS.
 */
function legacyRetryDelayMs(value) {
  if (!Array.isArray(value) || value.length === 0) return DEFAULT_RETRY_DELAY_MS
  const first = value[0]
  if (typeof first !== 'number' || !Number.isFinite(first)) return DEFAULT_RETRY_DELAY_MS
  return Math.min(Math.max(Math.round(first), MIN_RETRY_DELAY_MS), MAX_RETRY_DELAY_MS)
}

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
 * Incremental tool-call identity evidence for one stream attempt. DSH
 * 0.3.0-rc.4's BlockAssembler synthesizes `call-<index>` whenever a
 * `tool-call-delta` carries a nullish id, so assembled blocks alone hide the
 * original defect. This accumulator keeps only per-index facts, never the
 * raw chunk list, so a long stream cannot grow memory without bound.
 *
 * A missing id on a continuation delta is legal when an earlier delta for
 * the same index supplied a non-blank id. A `block-end` carrying a tool-call
 * block is authoritative for that index, and only the first one counts — the
 * same rule the native assembler uses. Truncated and errored streams are
 * handled by the caller's finish logic and are never inspected here.
 * @returns {{push: (chunk: unknown) => void, findings: () => object[]}} bounded accumulator.
 */
export function createToolCallEvidence() {
  /** @type {Map<unknown, object>} */
  const byIndex = new Map()
  return {
    push(chunk) {
      if (chunk === null || typeof chunk !== 'object') return
      const isToolDelta = chunk.type === 'tool-call-delta'
      const isToolBlockEnd = chunk.type === 'block-end'
        && chunk.block !== null && typeof chunk.block === 'object'
        && chunk.block.type === 'tool-call'
      if (!isToolDelta && !isToolBlockEnd) return
      let entry = byIndex.get(chunk.index)
      if (entry === undefined) {
        entry = {
          index: chunk.index,
          hasId: false,
          hasName: false,
          blankIdSeen: false,
          blankNameSeen: false,
          observedId: undefined,
          observedName: undefined,
          deltaCount: 0,
        }
        byIndex.set(chunk.index, entry)
      }
      if (isToolDelta) {
        entry.deltaCount += 1
        if (!isBlankToolField(chunk.id)) {
          entry.hasId = true
        } else if (!entry.blankIdSeen) {
          entry.blankIdSeen = true
          entry.observedId = chunk.id
        }
        if (!isBlankToolField(chunk.name)) {
          entry.hasName = true
        } else if (!entry.blankNameSeen) {
          entry.blankNameSeen = true
          entry.observedName = chunk.name
        }
      } else if (entry.block === undefined) {
        entry.block = chunk.block
      }
    },
    findings() {
      const findings = []
      for (const entry of byIndex.values()) {
        const blockIdOk = entry.block !== undefined && !isBlankToolField(entry.block.id)
        const blockNameOk = entry.block !== undefined && !isBlankToolField(entry.block.name)
        const missingId = !entry.hasId && !blockIdOk
        const missingName = !entry.hasName && !blockNameOk
        if (missingId || missingName) {
          findings.push({
            index: entry.index,
            missingId,
            missingName,
            deltaCount: entry.deltaCount,
            observedId: entry.observedId,
            observedName: entry.observedName,
          })
        }
      }
      return findings
    },
  }
}

/**
 * Batch form of {@link createToolCallEvidence} for plain chunk arrays.
 * @param {readonly object[]} chunks - raw stream chunks seen before the finish.
 * @returns {object[]} findings, empty when every tool call had real identity.
 */
export function findMalformedToolCallDeltas(chunks) {
  if (!Array.isArray(chunks)) throw new TypeError('chunks must be an array')
  const evidence = createToolCallEvidence()
  for (const chunk of chunks) evidence.push(chunk)
  return evidence.findings()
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
    ? 'Tool Call Guard 已拦截畸形的工具调用（工具 id 或 name 为空），自动重试未启用。请重新发送，或调整模型输出后继续。'
    : `Tool Call Guard 已拦截畸形的工具调用（工具 id 或 name 为空），自动重试 ${maxRetries} 次后仍未恢复。`
      + '请重新发送，或调整模型输出后继续。'
  return { message, code: EMPTY_TOOL_CALL_CODE }
}

/**
 * Validate and detach plugin configuration. Values are intentionally bounded:
 * 0 through 5 retries and one integer delay of 500 through 10000 milliseconds
 * used for every retry. The new single value wins whenever a number is
 * supplied; `null` means the field was cleared (an optional schema number
 * passes null through) and is treated like an absent value, so an older
 * `retryDelaysMs` array contributes its clipped first value instead.
 * @param {unknown} [raw] - untrusted row config or already schema-resolved config.
 * @returns {{readonly maxRetries: number, readonly retryDelayMs: number}} normalized detached config.
 */
export function normalizeConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('tool-call-guard: config must be an object')
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.includes(key)) {
      throw new TypeError(`tool-call-guard: unknown config key "${key}"`)
    }
  }

  const maxRetries = raw.maxRetries === undefined ? DEFAULT_MAX_RETRIES : raw.maxRetries
  if (
    !Number.isInteger(maxRetries)
    || maxRetries < 0
    || maxRetries > MAX_RETRIES_HARD_LIMIT
  ) {
    throw new RangeError(
      `tool-call-guard: maxRetries must be an integer from 0 through ${MAX_RETRIES_HARD_LIMIT}`,
    )
  }

  let retryDelayMs
  if (raw.retryDelayMs !== undefined && raw.retryDelayMs !== null) {
    if (
      !Number.isInteger(raw.retryDelayMs)
      || raw.retryDelayMs < MIN_RETRY_DELAY_MS
      || raw.retryDelayMs > MAX_RETRY_DELAY_MS
    ) {
      throw new RangeError(
        `tool-call-guard: retryDelayMs must be an integer from ${MIN_RETRY_DELAY_MS} through ${MAX_RETRY_DELAY_MS}`,
      )
    }
    retryDelayMs = raw.retryDelayMs
  } else {
    retryDelayMs = legacyRetryDelayMs(raw.retryDelaysMs)
  }

  // Display-only setting: schema-resolved rows always carry it, so it is
  // validated here but kept out of the returned retry policy.
  normalizeStatsRefresh(raw[STATS_REFRESH_KEY])

  return Object.freeze({
    maxRetries,
    retryDelayMs,
  })
}
