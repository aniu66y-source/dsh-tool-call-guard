/**
 * Tool Call Guard — Host entry for the DSH bundle.
 *
 * The running DSH installation supplies @deepseek-ai/schemastery,
 * @deepseek-ai/dsh-llm, @deepseek-ai/cordis and @deepseek-ai/dsh-home-paths.
 * Version compatibility is declared in package.json.
 */

import z from '@deepseek-ai/schemastery'
import { Service } from '@deepseek-ai/cordis'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { BlockAssembler, LlmError, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { installGuard } from './src/engine.js'
import { BlockedCounter } from './src/stats.js'
import { watchBlockedCount } from './src/stats-watch.js'
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_STATS_REFRESH,
  LEGACY_RETRY_DELAYS_KEY,
  MAX_RETRIES_HARD_LIMIT,
  MAX_RETRY_DELAY_MS,
  MIN_RETRY_DELAY_MS,
  STATS_REFRESH_MODES,
} from './src/policy.js'

/** Cordis plugin name. */
export const name = 'tool-call-guard'

/** Cordis service key and Remote namespace of the read-only block-count endpoint. */
export const STATS_SERVICE = 'toolCallGuard'

/**
 * Runtime row schema. Defaults are two retries with one uniform 1000 ms wait
 * before each retry; configuration may choose 0 through 5 retries and one
 * retryDelayMs value from 500 through 10000 milliseconds.
 *
 * The retry fields and the display-only `statsRefresh` are `.volatile()` so
 * the plugin page's row configuration form
 * can edit them in place (through the native config form controller) without
 * restarting the plugin; the engine reads the live handles at every decision.
 * Profile rows that still carry the older `retryDelaysMs` array remain valid:
 * the engine clips its first entry into the new range when no explicit
 * `retryDelayMs` was supplied, and the new single value wins when both exist.
 *
 * `retryDelayMs` deliberately has no schema-level default. DSH's settings
 * form projection resolves a schema default without looking at the raw row,
 * which would show 1000 ms for a legacy row that actually waits its array's
 * first value (for example 2000 ms), and saving the projected form would then
 * silently replace that legacy value. Without the default the projected value
 * is present only when `retryDelayMs` was explicitly configured; the Client
 * falls back to the legacy array's first value and then to the 1000 ms
 * default, exactly like the engine. The legacy field is declared so that the
 * same projection can expose the value that is really in effect; it is a
 * permissive field because old rows are clipped by the policy, never rejected
 * by the schema.
 */
export const Config = z.object({
  maxRetries: z.number().step(1).min(0).max(MAX_RETRIES_HARD_LIMIT)
    .default(DEFAULT_MAX_RETRIES)
    .description('Maximum automatic retries per session, agent, turn, and step (0 through 5).')
    .volatile(),
  retryDelayMs: z.number().step(1).min(MIN_RETRY_DELAY_MS).max(MAX_RETRY_DELAY_MS)
    .description('Integer millisecond delay used before every automatic retry (500 through 10000).')
    .volatile(),
  [LEGACY_RETRY_DELAYS_KEY]: z.any()
    .description('Legacy retry delay array from rows written before 0.1.4; only its first entry is used, when no explicit retryDelayMs is configured.')
    .volatile(),
  statsRefresh: z.union(STATS_REFRESH_MODES)
    .default(DEFAULT_STATS_REFRESH)
    .description('Plugin-page display refresh only: eachBlock (default, refresh on every interception), every5m, or off. Counting and persistence are never affected.')
    .volatile(),
})

/**
 * Join a call's cancellation with the owning plugin's lifetime. Either signal
 * aborts the watch iterator and releases its counter subscription.
 * @param {...(AbortSignal | undefined)} signals - candidate signals.
 * @returns {AbortSignal | undefined} one combined signal, or undefined when none exist.
 */
function combineSignals(...signals) {
  const list = signals.filter((signal) => signal !== undefined && signal !== null)
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  return AbortSignal.any(list)
}

/**
 * Read-only Remote endpoints for the interception count:
 *   - `stats()`: one unary read of the persisted count.
 *   - `watch()`: a stream Remote (Typert `mode: 'stream'`) that yields one
 *     opening snapshot and then one snapshot per actually intercepted batch.
 *     Clients reconnect by re-opening the stream and reading the snapshot
 *     again; no event is replayed and no polling or timer exists on the Host.
 * The service key and namespace are plain identifiers so they stay safe both
 * as a Cordis key and as a Client `remote` namespace for a scoped package.
 * @param {BlockedCounter} stats - the plugin's counter.
 * @param {AbortSignal} lifetimeSignal - aborted when the owning plugin disposes.
 */
function createStatsService(stats, lifetimeSignal) {
  return class ToolCallGuardStatsService extends Service {
    constructor(ctx) {
      super(ctx, STATS_SERVICE)
      // Bind inside the constructor: Cordis returns a proxy from `new`, so a
      // binding built later would carry the proxy instead of this instance.
      this.typertRemote = Object.freeze({
        service: this,
        serviceKey: STATS_SERVICE,
        namespace: STATS_SERVICE,
      })
    }

    /** @returns {Promise<{totalBlocked: number}>} only the persisted count. */
    async stats() {
      return { totalBlocked: await stats.read() }
    }

    /**
     * Stream one snapshot now and one after each actual interception.
     * @param {object} _args - strict JSON args object (empty in practice).
     * @param {AbortSignal} [signal] - call cancellation supplied by the Gateway.
     * @returns {AsyncGenerator<{totalBlocked: number}>} live count snapshots.
     */
    watch(_args, signal) {
      return watchBlockedCount(stats, { signal: combineSignals(lifetimeSignal, signal) })
    }

    /** Live watch subscribers attached to this service's counter (diagnostics/tests only). */
    watchSubscriberCount() {
      return stats.subscriberCount
    }
  }
}

/**
 * Mount the guard's stream validation and request-error retry listeners, the
 * persistent interception counter, and its read-only Remote endpoints.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{maxRetries?: number, retryDelayMs?: number, retryDelaysMs?: number[]}} [config] - validated or defaulted row config (live volatile handles after Loader resolution).
 */
export function apply(ctx, config = {}) {
  // A dedicated state file (not profile configuration) holds only the count:
  // $DSH_HOME/state/tool-call-guard/blocked-count.json.
  const stats = new BlockedCounter(
    dshPath('state', 'tool-call-guard', 'blocked-count.json'),
    ctx.logger,
  )
  installGuard(ctx, config, {
    isAgentLoopRequest,
    LlmError,
    BlockAssembler,
    stats,
    logger: ctx.logger,
  })
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    try {
      lifetime.abort(new Error('tool-call-guard plugin disposed'))
    } catch {
      // Aborting an already-aborted lifetime controller is harmless.
    }
  }, 'tool-call-guard: stats watch lifetime')
  try {
    ctx.plugin(createStatsService(stats, lifetime.signal))
  } catch (error) {
    ctx.logger?.warn?.(
      'tool-call-guard: could not serve the blocked-count endpoint (%s)',
      error instanceof Error ? error.message : String(error),
    )
  }
}
