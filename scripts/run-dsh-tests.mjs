import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Every scratch write is redirected into one caller-chosen isolation root.
// TOOL_CALL_GUARD_TEST_ROOT is explicit; the fallback is a portable OS-temp
// subdirectory, so no machine-specific task path is embedded in the repo.
// Local runs that need a fixed scratch area should export the variable.
const isolationRoot = path.resolve(
  process.env.TOOL_CALL_GUARD_TEST_ROOT || path.join(os.tmpdir(), 'dsh-tool-call-guard-tests'),
)
const testTmp = path.join(isolationRoot, 'tmp')
const testHome = path.join(isolationRoot, 'dsh-home')
const testCache = path.join(isolationRoot, 'cache')

// Never aim the suite's DSH_HOME (or its scratch root) at the ambient real
// profile: the guard persists its counter under DSH_HOME and must not write it.
const ambientHome = process.env.DSH_HOME
if (ambientHome !== undefined && ambientHome !== '') {
  const realHome = path.resolve(ambientHome)
  const isInsideRealHome = (candidate) => {
    if (candidate === realHome) return true
    const relative = path.relative(realHome, candidate)
    if (relative === '') return true
    if (path.isAbsolute(relative)) return false
    if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false
    return true
  }
  if (isInsideRealHome(isolationRoot) || isInsideRealHome(testHome)) {
    console.error(
      `TOOL_CALL_GUARD_TEST_ROOT (${isolationRoot}) must not resolve inside DSH_HOME (${realHome}); `
      + 'the guard writes its counter under DSH_HOME, so choose a separate scratch root.',
    )
    process.exit(2)
  }
}

for (const dir of [isolationRoot, testTmp, testHome, testCache]) {
  mkdirSync(dir, { recursive: true })
}

const runtime = process.env.DSH_NODE_EXECUTABLE
if (!runtime) {
  console.error(
    'Tool Call Guard integration tests need a DSH runtime. '
    + 'Set DSH_NODE_EXECUTABLE to its Electron executable and DSH_INSTALL_DIR to its @deepseek-ai/dsh package.',
  )
  process.exit(2)
}

if (!existsSync(runtime)) {
  console.error(
    'Tool Call Guard integration tests need a running/installed Desktop DSH runtime. '
    + 'Set DSH_NODE_EXECUTABLE to its Electron executable and DSH_INSTALL_DIR to its @deepseek-ai/dsh package.',
  )
  process.exit(2)
}
if (!process.env.DSH_INSTALL_DIR) {
  console.error('DSH_INSTALL_DIR is not set; run this script from a DSH profile shell or set it explicitly.')
  process.exit(2)
}

const hook = pathToFileURL(path.join(root, 'test', 'dsh-resolve-hook.mjs')).href
const testFile = path.join(root, 'test', 'integration.test.mjs')
const passthrough = process.argv.slice(2)
const result = spawnSync(
  runtime,
  ['--import', hook, '--test', ...passthrough, testFile],
  {
    cwd: root,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      TOOL_CALL_GUARD_TEST_TMP: testTmp,
      DSH_HOME: testHome,
      TMP: testTmp,
      TEMP: testTmp,
      TMPDIR: testTmp,
      XDG_CACHE_HOME: testCache,
    },
    stdio: 'inherit',
    windowsHide: true,
  },
)
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
