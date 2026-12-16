/**
 * Persistent count of actually intercepted malformed tool-call batches.
 *
 * The store deliberately holds one non-negative integer and nothing else: no
 * prompts, tool names, arguments, session ids, or error text are written to
 * disk. Every increment and read re-reads the small count file while sharing
 * one in-process queue per file path, so concurrent interceptions, plugin
 * reloads, and a replacement plugin instance cannot lose or regress an
 * increment. Saves use an atomic replace so no partial file is ever visible.
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Only the count is stored; the file format is `{ "totalBlocked": <non-negative integer> }`. */
export const BLOCKED_COUNT_FIELD = 'totalBlocked'

/** Shared per-file operation chains, so instances for the same file never interleave. */
const queues = new Map()

function enqueueFileTask(filePath, task) {
  const previous = queues.get(filePath) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => undefined, () => undefined)
  queues.set(filePath, tail)
  void tail.then(() => {
    if (queues.get(filePath) === tail) queues.delete(filePath)
  })
  return run
}

/** Parse a persisted count file; returns `undefined` when the content is not a valid count. */
export function parseBlockedCount(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const value = parsed[BLOCKED_COUNT_FIELD]
  if (!Number.isSafeInteger(value) || value < 0) return undefined
  return value
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Serialized, restart-persistent counter backed by a single small JSON file.
 */
export class BlockedCounter {
  /**
   * @param {string} filePath - absolute path of the count file.
   * @param {{warn?: Function, info?: Function, error?: Function}} [logger] - optional observer.
   */
  constructor(filePath, logger) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('tool-call-guard: stats file path is required')
    }
    this.filePath = filePath
    this.logger = logger
    /** @type {number} */
    this.totalBlocked = 0
    this.warnedMalformed = false
    this.warnedReadError = false
    this.tmpCounter = 0
    /** @type {Set<(value: number) => void>} */
    this.listeners = new Set()
  }

  #log(level, message) {
    try {
      const fn = this.logger?.[level]
      if (typeof fn === 'function') fn.call(this.logger, message)
    } catch {
      // A logger failure must never break counting or interception.
    }
  }

  /** Read the persisted count; `undefined` when missing, unreadable, or malformed. */
  async #readPersisted() {
    let text
    try {
      text = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT' && !this.warnedReadError) {
        this.warnedReadError = true
        this.#log('warn', `tool-call-guard: could not read blocked-count file (${errorText(error)}); starting from 0`)
      }
      return undefined
    }
    const value = parseBlockedCount(text)
    if (value === undefined) {
      if (!this.warnedMalformed) {
        this.warnedMalformed = true
        this.#log('warn', 'tool-call-guard: blocked-count file is malformed; starting from 0')
      }
      return undefined
    }
    return value
  }

  async #persist(value) {
    const directory = dirname(this.filePath)
    await mkdir(directory, { recursive: true })
    const tempPath = `${this.filePath}.${process.pid}.${++this.tmpCounter}.tmp`
    await writeFile(tempPath, JSON.stringify({ [BLOCKED_COUNT_FIELD]: value }), { encoding: 'utf8', mode: 0o600 })
    try {
      await rename(tempPath, this.filePath)
    } catch (error) {
      try {
        await unlink(tempPath)
      } catch {
        // Best effort cleanup of our own temporary file.
      }
      throw error
    }
  }

  /**
   * Observe every accepted in-memory count, including increments whose disk
   * write later fails. Listener failures are isolated from counting.
   * @param {(value: number) => void} listener - called synchronously after each increment updates the count.
   * @returns {() => void} disposer that stops observing (idempotent).
   */
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('tool-call-guard: stats listener must be a function')
    this.listeners.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
    }
  }

  /** Number of currently attached observers. */
  get subscriberCount() {
    return this.listeners.size
  }

  #notify(value) {
    for (const listener of [...this.listeners]) {
      try {
        listener(value)
      } catch {
        // An observer failure must never alter counting or interception.
      }
    }
  }

  /**
   * Count one actually intercepted malformed batch. The increment is
   * serialized per count file with a fresh read of the persisted value, so
   * neither concurrent interceptions nor a replacement plugin instance can
   * lose an increment. A persistence failure is logged and never alters
   * interception behavior or the in-memory total.
   * @returns {Promise<number>} the new in-memory total.
   */
  increment() {
    return enqueueFileTask(this.filePath, async () => {
      const persisted = await this.#readPersisted()
      const base = Math.max(this.totalBlocked, persisted ?? 0)
      const value = base < Number.MAX_SAFE_INTEGER ? base + 1 : base
      this.totalBlocked = value
      // Observers see the new total before the disk write settles so a slow or
      // failing disk never delays the live display; persistence still follows
      // in this serialized task and the in-memory value is the next base.
      this.#notify(value)
      try {
        await this.#persist(value)
        this.warnedMalformed = false
        this.warnedReadError = false
      } catch (error) {
        this.#log('warn', `tool-call-guard: could not persist blocked count (${errorText(error)})`)
      }
      return value
    })
  }

  /**
   * Read the persisted total, waiting for any queued increments and writes.
   * @returns {Promise<number>} the current total.
   */
  read() {
    return enqueueFileTask(this.filePath, async () => {
      const persisted = await this.#readPersisted()
      if (persisted !== undefined && persisted > this.totalBlocked) {
        this.totalBlocked = persisted
        this.warnedMalformed = false
        this.warnedReadError = false
      }
      return this.totalBlocked
    })
  }

  /** Resolve after every operation queued so far for this count file has settled. */
  async flush() {
    await (queues.get(this.filePath) ?? Promise.resolve())
  }
}
