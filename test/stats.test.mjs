import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { BlockedCounter, parseBlockedCount } from '../src/stats.js'
import { createStatsSnapshot, watchBlockedCount } from '../src/stats-watch.js'

const tempBase = process.env.TOOL_CALL_GUARD_TEST_TMP || os.tmpdir()
let root

test.before(async () => {
  root = await mkdtemp(path.join(tempBase, 'tool-call-guard-stats-'))
})

test.after(async () => {
  await rm(root, { recursive: true, force: true })
})

async function makeDir(name) {
  return mkdtemp(path.join(root, `${name}-`))
}

function makeLogger() {
  return {
    warnings: [],
    warn(message) {
      this.warnings.push(message)
    },
  }
}

test('parseBlockedCount accepts only a non-negative integer in the totalBlocked field', () => {
  assert.equal(parseBlockedCount('{"totalBlocked":0}'), 0)
  assert.equal(parseBlockedCount('{"totalBlocked":42}'), 42)
  assert.equal(parseBlockedCount('{"totalBlocked":7,"other":"ignored"}'), 7)
  for (const text of [
    '',
    'not json',
    'null',
    '[]',
    '{}',
    '{"totalBlocked":-1}',
    '{"totalBlocked":1.5}',
    '{"totalBlocked":"3"}',
    '{"totalBlocked":null}',
    '{"totalBlocked":9007199254740992}',
    '3',
  ]) {
    assert.equal(parseBlockedCount(text), undefined, text)
  }
})

test('an empty or missing file starts at 0 and increments persist only the count', async () => {
  const dir = await makeDir('basic')
  const file = path.join(dir, 'blocked-count.json')
  const logger = makeLogger()
  const store = new BlockedCounter(file, logger)
  assert.equal(await store.read(), 0)
  assert.equal(await store.increment(), 1)
  assert.equal(await store.increment(), 2)
  await store.flush()
  const raw = await readFile(file, 'utf8')
  assert.deepEqual(JSON.parse(raw), { totalBlocked: 2 })
  assert.deepEqual(Object.keys(JSON.parse(raw)), ['totalBlocked'])
  assert.deepEqual(await readdir(dir), ['blocked-count.json'], 'no temporary files may remain')
  assert.deepEqual(logger.warnings, [])
})

test('the count persists across store restarts and continues from the saved value', async () => {
  const dir = await makeDir('restart')
  const file = path.join(dir, 'nested', 'state', 'blocked-count.json')
  const first = new BlockedCounter(file, makeLogger())
  await first.increment()
  await first.increment()
  await first.increment()
  await first.flush()
  assert.equal(await first.read(), 3)

  // A new instance models a plugin reload or a Host restart.
  const second = new BlockedCounter(file, makeLogger())
  assert.equal(await second.read(), 3)
  assert.equal(await second.increment(), 4)
  await second.flush()
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { totalBlocked: 4 })
})

test('concurrent increments are serialized and no count is lost', async () => {
  const dir = await makeDir('concurrent')
  const file = path.join(dir, 'blocked-count.json')
  const store = new BlockedCounter(file, makeLogger())
  const increments = Array.from({ length: 40 }, () => store.increment())
  const unorderedRead = store.read()
  const values = await Promise.all([...increments, unorderedRead])
  assert.equal(values.at(-1), 40, 'a read queued after all increments must observe every one')
  await store.flush()
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { totalBlocked: 40 })
  assert.deepEqual(await readdir(dir), ['blocked-count.json'])
})

test('a malformed count file is reported and replaced by a valid count on the next increment', async () => {
  const dir = await makeDir('malformed')
  const file = path.join(dir, 'blocked-count.json')
  await writeFile(file, '{not valid json', 'utf8')
  const logger = makeLogger()
  const store = new BlockedCounter(file, logger)
  assert.equal(await store.read(), 0)
  assert.equal(logger.warnings.length, 1)
  assert.match(logger.warnings[0], /malformed/)
  assert.equal(await store.increment(), 1)
  await store.flush()
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { totalBlocked: 1 })
})

test('a persistence failure never rejects an increment and keeps counting in memory', async () => {
  const dir = await makeDir('failure')
  // A directory at the target path makes the atomic replace fail.
  const file = path.join(dir, 'blocked-count.json')
  await mkdir(file)
  const logger = makeLogger()
  const store = new BlockedCounter(file, logger)
  assert.equal(await store.increment(), 1)
  assert.equal(await store.increment(), 2)
  assert.equal(await store.read(), 2)
  await store.flush()
  const persistWarnings = logger.warnings.filter((warning) => /could not persist/.test(warning))
  assert.equal(persistWarnings.length, 2)
  assert.equal(logger.warnings.some((warning) => /could not read blocked-count file/.test(warning)), true)
})

test('a non-empty file path is required', () => {
  assert.throws(() => new BlockedCounter(undefined), TypeError)
  assert.throws(() => new BlockedCounter(''), TypeError)
})

test('subscribers observe each accepted increment, unsubscribe idempotently, and cannot break counting', async () => {
  const dir = await makeDir('subscribe')
  const file = path.join(dir, 'blocked-count.json')
  const store = new BlockedCounter(file, makeLogger())
  const seen = []
  const dispose = store.subscribe((value) => seen.push(value))
  assert.equal(store.subscriberCount, 1)
  store.subscribe(() => { throw new Error('observer failed') })
  assert.equal(store.subscriberCount, 2)
  await store.increment()
  await store.increment()
  assert.deepEqual(seen, [1, 2], 'a throwing observer must not hide increments from later observers')
  dispose()
  dispose()
  assert.equal(store.subscriberCount, 1)
  await store.increment()
  assert.deepEqual(seen, [1, 2], 'the disposer stops notifications')
  assert.throws(() => store.subscribe(null), TypeError)
})

test('snapshots are fresh JSON objects carrying only the count', () => {
  const first = createStatsSnapshot(4)
  const second = createStatsSnapshot(4)
  assert.deepEqual(first, { totalBlocked: 4 })
  assert.notEqual(first, second)
  assert.deepEqual(Object.keys(first), ['totalBlocked'])
})

test('watch yields an opening snapshot and exactly one item per actual increment, in order', async () => {
  const dir = await makeDir('watch')
  const store = new BlockedCounter(path.join(dir, 'blocked-count.json'), makeLogger())
  await store.increment()
  await store.increment()
  const watcher = watchBlockedCount(store, {})[Symbol.asyncIterator]()
  try {
    assert.deepEqual(await watcher.next(), { value: { totalBlocked: 2 }, done: false })
    assert.equal(store.subscriberCount, 1)
    await Promise.all([store.increment(), store.increment(), store.increment()])
    assert.deepEqual(await watcher.next(), { value: { totalBlocked: 3 }, done: false })
    assert.deepEqual(await watcher.next(), { value: { totalBlocked: 4 }, done: false })
    assert.deepEqual(await watcher.next(), { value: { totalBlocked: 5 }, done: false })
    assert.deepEqual(await store.read(), 5)
  } finally {
    await watcher.return()
  }
  assert.equal(store.subscriberCount, 0, 'returning the watcher releases its subscription')
})

test('watch has no timer or polling: it stays quiet until the next interception', async () => {
  const dir = await makeDir('quiet')
  const store = new BlockedCounter(path.join(dir, 'blocked-count.json'), makeLogger())
  const controller = new AbortController()
  const watcher = watchBlockedCount(store, { signal: controller.signal })[Symbol.asyncIterator]()
  try {
    assert.deepEqual(await watcher.next(), { value: { totalBlocked: 0 }, done: false })
    const pending = watcher.next()
    const quiet = await Promise.race([
      pending.then(() => 'item'),
      sleep(80).then(() => 'quiet'),
    ])
    assert.equal(quiet, 'quiet', 'no item may be emitted without an actual interception')
    await store.increment()
    assert.deepEqual(await pending, { value: { totalBlocked: 1 }, done: false })
  } finally {
    await watcher.return()
  }
})

test('aborting a pending watch wakes it immediately and removes the subscription', async () => {
  const dir = await makeDir('watch-abort')
  const store = new BlockedCounter(path.join(dir, 'blocked-count.json'), makeLogger())
  const controller = new AbortController()
  const watcher = watchBlockedCount(store, { signal: controller.signal })[Symbol.asyncIterator]()
  assert.deepEqual(await watcher.next(), { value: { totalBlocked: 0 }, done: false })
  const pending = watcher.next()
  const abortedAt = performance.now()
  controller.abort()
  const ended = await pending
  const elapsed = performance.now() - abortedAt
  assert.equal(ended.done, true)
  assert.ok(elapsed < 100, `abort must wake the watcher promptly; took ${elapsed.toFixed(1)} ms`)
  assert.equal(store.subscriberCount, 0)

  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  const second = watchBlockedCount(store, { signal: alreadyAborted.signal })[Symbol.asyncIterator]()
  assert.equal((await second.next()).done, true)
  assert.equal(store.subscriberCount, 0)
})

test('a persistence failure still notifies watchers and a throwing observer never affects interception counting', async () => {
  const dir = await makeDir('watch-failure')
  const file = path.join(dir, 'blocked-count.json')
  await mkdir(file)
  const store = new BlockedCounter(file, makeLogger())
  const controller = new AbortController()
  const watcher = watchBlockedCount(store, { signal: controller.signal })[Symbol.asyncIterator]()
  try {
    assert.deepEqual(await watcher.next(), { value: { totalBlocked: 0 }, done: false })
    store.subscribe(() => { throw new Error('observer failed') })
    const pending = watcher.next()
    assert.equal(await store.increment(), 1)
    assert.deepEqual(await pending, { value: { totalBlocked: 1 }, done: false })
    assert.equal(await store.increment(), 2)
    assert.equal(await store.read(), 2, 'the in-memory count survives the persistence failure')
  } finally {
    await watcher.return()
  }
  assert.equal(store.subscriberCount, 1, 'only the throwing observer remains subscribed')
})

test('multiple watchers are independent, repeated subscribe/unsubscribe cycles are idempotent, and concurrent increments reach every live watcher', async () => {
  const dir = await makeDir('multi-watch')
  const store = new BlockedCounter(path.join(dir, 'blocked-count.json'), makeLogger())
  const firstController = new AbortController()
  const secondController = new AbortController()
  const first = watchBlockedCount(store, { signal: firstController.signal })[Symbol.asyncIterator]()
  const second = watchBlockedCount(store, { signal: secondController.signal })[Symbol.asyncIterator]()
  try {
    assert.deepEqual(await first.next(), { value: { totalBlocked: 0 }, done: false })
    assert.deepEqual(await second.next(), { value: { totalBlocked: 0 }, done: false })
    assert.equal(store.subscriberCount, 2)

    const firstFirst = first.next()
    const firstSecond = first.next()
    const secondOnly = second.next()
    await Promise.all([store.increment(), store.increment(), store.increment()])
    assert.deepEqual(await firstFirst, { value: { totalBlocked: 1 }, done: false })
    assert.deepEqual(await firstSecond, { value: { totalBlocked: 2 }, done: false })
    assert.deepEqual(await secondOnly, { value: { totalBlocked: 1 }, done: false })
    assert.deepEqual(await second.next(), { value: { totalBlocked: 2 }, done: false })
    assert.deepEqual(await second.next(), { value: { totalBlocked: 3 }, done: false })

    // Ending one watcher twice must not disturb the other.
    await first.return()
    await first.return()
    assert.equal(store.subscriberCount, 1)
    assert.equal((await first.next()).done, true)
    await store.increment()
    assert.deepEqual(await second.next(), { value: { totalBlocked: 4 }, done: false })

    // Repeated subscribe/abort cycles leave exactly one listener per live watcher.
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const controller = new AbortController()
      const watcher = watchBlockedCount(store, { signal: controller.signal })[Symbol.asyncIterator]()
      assert.deepEqual(await watcher.next(), { value: { totalBlocked: 4 }, done: false })
      assert.equal(store.subscriberCount, 2)
      const pending = watcher.next()
      controller.abort()
      assert.equal((await pending).done, true)
      assert.equal(store.subscriberCount, 1)
    }
  } finally {
    secondController.abort()
    await second.return()
  }
  assert.equal(store.subscriberCount, 0)
})

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
