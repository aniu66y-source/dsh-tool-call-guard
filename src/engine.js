/**
 * Host-only Tool Call Guard engine. It installs exactly two decision hooks:
 *   - llm/stream: pass deltas through, hold the terminal finish, validate the
 *     assembled blocks, and replace malformed successful finishes with the
 *     custom EMPTY_TOOL_CALL error (or throw from the stream on the last try).
 *   - agent/request-error: recognize only EMPTY_TOOL_CALL and perform a
 *     bounded, cancellable retry keyed by session + agent + turn + step.
 *
 * No prompt text is injected, no tool result is fabricated, and no session
 * event is appended by this module.
 */

import {
  BLOCKED_FAILURE_MESSAGE,
  EMPTY_TOOL_CALL_CODE,
  LEGACY_RETRY_DELAYS_KEY,
  createBlockedErrorFinish,
  createToolCallEvidence,
  createExhaustedFailure,
  findMalformedToolCalls,
  normalizeConfig,
} from './policy.js'

/** A `.volatile()` Config field arrives as a live handle object with `.get()`. */
function unwrapLiveValue(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return value
    }
  }
  return value
}

/** Detach the raw config (plain values or live handles) into plain candidate values. */
function plainConfig(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return raw
  const plain = {}
  for (const key of Object.keys(raw)) plain[key] = unwrapLiveValue(raw[key])
  return plain
}

function sessionIdOf(agent) {
  const value = agent?.session?.id ?? agent?.id
  return value === undefined || value === null ? undefined : String(value)
}

/**
 * Install the guard on a Cordis context.
 * @param {object} ctx - plugin context exposing on/effect and optional logger.
 * @param {object} [rawConfig] - config values; omitted fields use the bounded defaults.
 * @param {object} deps - installed DSH runtime primitives.
 * @param {(request: object) => boolean} deps.isAgentLoopRequest - exact loop-request identity check.
 * @param {typeof import('@deepseek-ai/dsh-llm').LlmError} deps.LlmError - runtime error class from dsh-llm.
 * @param {typeof import('@deepseek-ai/dsh-llm').BlockAssembler} deps.BlockAssembler - native chunk assembler.
 * @returns {{dispose: () => void}} test-visible disposer mirroring plugin teardown.
 */
export function installGuard(ctx, rawConfig, deps) {
  const { isAgentLoopRequest, LlmError, BlockAssembler } = deps ?? {}
  if (typeof isAgentLoopRequest !== 'function') throw new TypeError('isAgentLoopRequest dependency is required')
  if (typeof LlmError !== 'function' || typeof LlmError.fromFailure !== 'function') {
    throw new TypeError('LlmError dependency is required')
  }
  if (typeof BlockAssembler !== 'function') throw new TypeError('BlockAssembler dependency is required')

  /**
   * The row schema has no default for `retryDelayMs`, so a resolved live
   * handle carries a value only when the single value was actually
   * configured. Reading the raw row keeps that distinction explicit even if
   * a schema default is ever reintroduced: an older profile row carrying
   * only `retryDelaysMs` still governs its wait. When the plugin runtime is
   * absent (direct embedders), the supplied values stand on their own.
   */
  function rawRowConfig() {
    try {
      const fiber = ctx?.fiber
      if (fiber === undefined || fiber === null || fiber.runtime === undefined || fiber.runtime === null) {
        return undefined
      }
      const raw = fiber.config
      return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined
    } catch {
      return undefined
    }
  }

  function configCandidate() {
    const candidate = plainConfig(rawConfig)
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return candidate
    const source = rawRowConfig()
    if (source === undefined) return candidate
    if (!Object.hasOwn(source, 'retryDelayMs') || source.retryDelayMs === undefined) {
      delete candidate.retryDelayMs
      // The legacy array is schema-declared, so the live handle normally
      // carries it; read the raw row as well so a legacy-only row still
      // governs its wait until an explicit retryDelayMs is saved.
      if (
        candidate[LEGACY_RETRY_DELAYS_KEY] === undefined
        && source[LEGACY_RETRY_DELAYS_KEY] !== undefined
      ) {
        candidate[LEGACY_RETRY_DELAYS_KEY] = source[LEGACY_RETRY_DELAYS_KEY]
      }
    }
    return candidate
  }

  // Fail loudly at install on an invalid startup config, exactly as before.
  let lastGoodConfig = normalizeConfig(configCandidate())
  const logger = deps?.logger ?? ctx.logger
  const lifetime = new AbortController()
  let disposed = false

  /** @type {Map<string, any>} */
  const statesByKey = new Map()
  /** @type {Map<string, any>} */
  const activeBySession = new Map()
  /** @type {WeakMap<object, number>} */
  const agentTokens = new WeakMap()
  let nextAgentToken = 1

  function tokenFor(agent) {
    if (agent === null || typeof agent !== 'object') return 0
    let token = agentTokens.get(agent)
    if (token === undefined) {
      token = nextAgentToken
      nextAgentToken += 1
      agentTokens.set(agent, token)
    }
    return token
  }

  function stateKey(sessionId, agent, turn, step) {
    return JSON.stringify([sessionId, tokenFor(agent), turn, step])
  }

  function log(level, message, ...args) {
    try {
      const fn = typeof logger?.[level] === 'function'
        ? logger[level].bind(logger)
        : typeof logger?.info === 'function' ? logger.info.bind(logger) : undefined
      fn?.(message, ...args)
    } catch {
      // Logging is an observer and must never alter a guard decision.
    }
  }

  /**
   * Volatile settings are live: read them at every decision so a saved change
   * applies without restarting the plugin. A schema-valid but semantically
   * invalid edit (for example a retryDelayMs outside 500–10000) keeps the
   * last valid configuration instead of breaking interception.
   */
  function currentConfig() {
    try {
      const next = normalizeConfig(configCandidate())
      lastGoodConfig = next
      return next
    } catch (error) {
      log(
        'warn',
        'tool-call-guard: live configuration is invalid; keeping the last valid configuration (%s)',
        error instanceof Error ? error.message : String(error),
      )
      return lastGoodConfig
    }
  }

  const stats = deps?.stats
  function recordBlocked() {
    if (stats === undefined || stats === null || typeof stats.increment !== 'function') return
    try {
      const pending = stats.increment()
      if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
        pending.catch((error) => {
          log('warn', 'tool-call-guard: could not update the block count (%s)', error instanceof Error ? error.message : String(error))
        })
      }
    } catch (error) {
      log('warn', 'tool-call-guard: could not update the block count (%s)', error instanceof Error ? error.message : String(error))
    }
  }

  function clearState(state) {
    if (!state || state.cleared) return
    state.cleared = true
    if (statesByKey.get(state.key) === state) statesByKey.delete(state.key)
    if (activeBySession.get(state.sessionId) === state) activeBySession.delete(state.sessionId)
    try {
      state.abort.abort()
    } catch {
      // AbortController.abort on an old controller is harmless; keep cleanup total.
    }
  }

  function clearSessionStates(sessionId) {
    if (sessionId === undefined) return
    for (const state of [...statesByKey.values()]) {
      if (state.sessionId === sessionId) clearState(state)
    }
    const active = activeBySession.get(sessionId)
    if (active !== undefined) clearState(active)
  }

  function clearAgentStates(agent) {
    if (agent === null || typeof agent !== 'object') return
    for (const state of [...statesByKey.values()]) {
      if (state.agent === agent) clearState(state)
    }
    for (const state of [...activeBySession.values()]) {
      if (state.agent === agent) clearState(state)
    }
  }

  function clearAllStates() {
    for (const state of [...statesByKey.values()]) clearState(state)
    for (const state of [...activeBySession.values()]) clearState(state)
    statesByKey.clear()
    activeBySession.clear()
  }

  /**
   * Wait for one retry delay, waking immediately on turn cancellation,
   * plugin disposal, or state cleanup (turn/step end or agent disposal).
   * @returns {Promise<boolean>} true only when the whole delay elapsed.
   */
  function waitForRetry(delayMs, signal, state) {
    return new Promise((resolve) => {
      if (signal?.aborted || lifetime.signal.aborted || state.cleared) {
        resolve(false)
        return
      }
      let settled = false
      let timer
      const finish = (elapsed) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        lifetime.signal.removeEventListener('abort', onAbort)
        state.abort.signal.removeEventListener('abort', onAbort)
        resolve(elapsed)
      }
      const onAbort = () => finish(false)
      timer = setTimeout(() => finish(true), delayMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      lifetime.signal.addEventListener('abort', onAbort, { once: true })
      state.abort.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  // Only tool-call identity fields are ever rendered: no arguments, text, or
  // user content reaches a log line, and each value is capped for privacy.
  const EVIDENCE_MAX_CHARS = 120
  function describeEvidence(value) {
    if (value === undefined) return 'undefined'
    let text
    try {
      text = JSON.stringify(value)
      if (text === undefined) text = typeof value === 'string' ? value : String(value)
    } catch {
      try { text = String(value) } catch { return '<unrenderable>' }
    }
    return text.length > EVIDENCE_MAX_CHARS ? `${text.slice(0, EVIDENCE_MAX_CHARS - 1)}…` : text
  }

  function blockedSummary(blockFindings, deltaFindings) {
    const parts = blockFindings.map((finding) => {
      const missing = [finding.missingId ? 'id' : '', finding.missingName ? 'name' : ''].filter(Boolean).join('+')
      return `#${finding.position}:${missing}`
    })
    for (const finding of deltaFindings) {
      const missing = [finding.missingId ? 'id' : '', finding.missingName ? 'name' : ''].filter(Boolean).join('+')
      parts.push(
        `delta#${describeEvidence(finding.index)}:${missing}`
        + `(id=${describeEvidence(finding.observedId)},name=${describeEvidence(finding.observedName)},deltas=${finding.deltaCount})`,
      )
    }
    return parts.join(',')
  }

  function guardStream(options, source) {
    return (async function* guardedStream() {
      const assembler = new BlockAssembler()
      // Keep bounded per-index identity evidence: rc.4 synthesizes an id for
      // a delta that never carried one, so blocks() alone cannot prove malice.
      const evidence = createToolCallEvidence()
      const sessionId = options?.sessionId === undefined || options.sessionId === null
        ? undefined
        : String(options.sessionId)
      let heldFinish
      let finishSeen = false

      for await (const chunk of source) {
        evidence.push(chunk)
        assembler.push(chunk)
        if (chunk?.type === 'finish') {
          heldFinish = chunk
          finishSeen = true
          break
        }
        // Text, reasoning, tool-call deltas, usage, and block frames are never
        // buffered behind model completion; consumers see each chunk as it arrives.
        yield chunk
      }

      // An adapter-level error/abort already blocks the assistant message.
      // Preserve its exact finish and let the native retry policies decide.
      if (finishSeen && (heldFinish.reason?.kind === 'error' || heldFinish.reason?.kind === 'aborted')) {
        yield heldFinish
        return
      }

      // Native BlockAssembler semantics: block-end is authoritative, open
      // blocks assemble from deltas, and max-tokens drops tool-call blocks.
      const blockFindings = findMalformedToolCalls(assembler.blocks())
      // A truncated stream drops tool calls natively and must stay untouched;
      // never turn its original (blank) deltas into a guard interception.
      const deltaFindings = assembler.finish?.kind === 'max-tokens'
        ? []
        : evidence.findings()
      if (blockFindings.length === 0 && deltaFindings.length === 0) {
        if (sessionId !== undefined) clearSessionStates(sessionId)
        if (finishSeen) yield heldFinish
        return
      }

      const state = sessionId === undefined ? undefined : activeBySession.get(sessionId)
      const summary = blockedSummary(blockFindings, deltaFindings)
      log(
        'warn',
        'tool-call-guard: blocked malformed tool-call batch (session=%s, retriesUsed=%s, malformed=%s)',
        sessionId ?? '<none>',
        state?.retriesUsed ?? 0,
        summary,
      )
      // Every actually intercepted malformed batch counts once, including a
      // batch intercepted again after a retry. Successes and ordinary provider
      // errors never reach this branch.
      recordBlocked()

      // Only the attempt after the entire retry budget was scheduled escalates
      // here. Throwing from the stream bypasses agent/request-error, so neither
      // this plugin nor an unbounded built-in always policy can retry the step.
      const config = currentConfig()
      if (state !== undefined && state.retriesUsed >= config.maxRetries) {
        clearState(state)
        const failure = createExhaustedFailure(config.maxRetries)
        log(
          'error',
          'tool-call-guard: retry budget exhausted (session=%s, turn=%s, step=%s, retries=%s, malformed=%s)',
          state.sessionId,
          state.turn,
          state.step,
          state.retriesUsed,
          summary,
        )
        throw LlmError.fromFailure(failure)
      }

      // Hold the original successful finish indefinitely; emit only the
      // synthetic error finish so no assistant message is committed.
      // With retries disabled the first interception is the terminal error;
      // use the same exhausted wording everywhere instead of two variants.
      const blockedMessage = config.maxRetries === 0
        ? createExhaustedFailure(0).message
        : BLOCKED_FAILURE_MESSAGE
      yield createBlockedErrorFinish(blockedMessage)
    })()
  }

  function onStream(options, next) {
    if (!isAgentLoopRequest(options)) return next()
    return guardStream(options, next())
  }

  async function onRequestError(payload, next) {
    const failure = payload?.failure
    if (failure?.code !== EMPTY_TOOL_CALL_CODE) return next()

    const config = currentConfig()
    const agent = payload?.agent
    const sessionId = sessionIdOf(agent)
    const signal = payload?.signal
    if (disposed || lifetime.signal.aborted || signal?.aborted || sessionId === undefined || agent === null || typeof agent !== 'object') {
      if (sessionId !== undefined) clearSessionStates(sessionId)
      return undefined
    }

    const turn = payload.turn
    const step = payload.step
    const key = stateKey(sessionId, agent, turn, step)
    let state = statesByKey.get(key)
    if (state === undefined) {
      state = {
        key,
        sessionId,
        agent,
        turn,
        step,
        retriesUsed: 0,
        cleared: false,
        abort: new AbortController(),
      }
      statesByKey.set(key, state)
    }
    // One loop step per Session is sequential; this active pointer lets the
    // stream layer, which receives only options.sessionId, find the bound key.
    activeBySession.set(sessionId, state)

    if (state.retriesUsed >= config.maxRetries) {
      log(
        'warn',
        'tool-call-guard: no retries remain (session=%s, turn=%s, step=%s)',
        sessionId,
        turn,
        step,
      )
      clearState(state)
      return undefined
    }

    const retryNumber = state.retriesUsed + 1
    const delayMs = config.retryDelayMs
    state.retriesUsed = retryNumber
    log(
      'warn',
      'tool-call-guard: scheduling malformed tool-call recovery (session=%s, turn=%s, step=%s, retry=%s/%s, delayMs=%s)',
      sessionId,
      turn,
      step,
      retryNumber,
      config.maxRetries,
      delayMs,
    )

    const waited = await waitForRetry(delayMs, signal, state)
    if (!waited || signal?.aborted || lifetime.signal.aborted || disposed || state.cleared) {
      log(
        'info',
        'tool-call-guard: retry cancelled or superseded (session=%s, turn=%s, step=%s, retry=%s)',
        sessionId,
        turn,
        step,
        retryNumber,
      )
      clearState(state)
      return undefined
    }

    log(
      'info',
      'tool-call-guard: retrying malformed tool-call step (session=%s, turn=%s, step=%s, retry=%s/%s)',
      sessionId,
      turn,
      step,
      retryNumber,
      config.maxRetries,
    )
    return { kind: 'retry' }
  }

  const disposers = []
  disposers.push(ctx.on('llm/stream', onStream))
  // Must wrap the rest of the waterfall, including the shipped llm-retry
  // plugin (registered without prepend): EMPTY_TOOL_CALL is owned here and
  // never delegated, so always-mode cannot turn exhaustion into a loop.
  disposers.push(ctx.on('agent/request-error', onRequestError, { prepend: true }))
  disposers.push(ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/start' || event?.type === 'turn/end'
      || event?.type === 'step/start' || event?.type === 'step/end') {
      clearSessionStates(String(session?.id))
    }
  }))
  disposers.push(ctx.on('agent/error', (payload) => { clearAgentStates(payload?.agent) }))
  disposers.push(ctx.on('agent/disposed', (payload) => { clearAgentStates(payload?.agent) }))

  const disposeEffect = ctx.effect(() => () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* keep cleanup total */ }
    }
    lifetime.abort(new Error('tool-call-guard plugin disposed'))
    clearAllStates()
  }, 'tool-call-guard')

  return {
    dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* keep cleanup total */ }
      }
      lifetime.abort(new Error('tool-call-guard disposed'))
      clearAllStates()
      try { disposeEffect?.() } catch { /* already disposed via owning fiber */ }
    },
    /** Read-only count for diagnostics/tests; no tool content or prompt is exposed. */
    activeStateCount() {
      return statesByKey.size
    },
  }
}
