/**
 * Tool Call Guard — Host-only DSH bundle entry.
 *
 * The running DSH installation supplies @deepseek-ai/schemastery and
 * @deepseek-ai/dsh-llm. Version compatibility is declared in package.json.
 */

import z from '@deepseek-ai/schemastery'
import { BlockAssembler, LlmError, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { installGuard } from './src/engine.js'
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAYS_MS,
  MAX_RETRIES_HARD_LIMIT,
  MAX_RETRY_DELAY_MS,
} from './src/policy.js'

/** Cordis plugin name. */
export const name = 'tool-call-guard'

/**
 * Runtime row schema. Defaults reproduce the design's fixed first-version
 * behavior (two retries, 500 ms then 1500 ms); configuration may lower or
 * shorten the bounded schedule but cannot raise the two-retry hard limit.
 */
export const Config = z.object({
  maxRetries: z.number().step(1).min(0).max(MAX_RETRIES_HARD_LIMIT)
    .default(DEFAULT_MAX_RETRIES)
    .description('Maximum automatic retries per session, agent, turn, and step (0 through 2).'),
  retryDelaysMs: z.array(z.number().step(1).min(1).max(MAX_RETRY_DELAY_MS))
    .min(1).max(MAX_RETRIES_HARD_LIMIT)
    .default([...DEFAULT_RETRY_DELAYS_MS])
    .description('Positive integer millisecond delays used in order for the retries.'),
})

/**
 * Mount the guard's stream validation and request-error retry listeners.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{maxRetries?: number, retryDelaysMs?: number[]}} [config] - validated or defaulted row config.
 */
export function apply(ctx, config = {}) {
  installGuard(ctx, config, { isAgentLoopRequest, LlmError, BlockAssembler })
}
