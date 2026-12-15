import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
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
const result = spawnSync(
  runtime,
  ['--import', hook, '--test', testFile],
  {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
    windowsHide: true,
  },
)
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
