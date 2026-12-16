/**
 * Test-only ESM resolution hook. It lets the workspace plugin resolve the
 * installed Desktop profile's shipped @deepseek-ai packages from app.asar,
 * without copying, unpacking, or installing anything into the DSH profile.
 */

import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const installedScope = path.dirname(process.env.DSH_INSTALL_DIR)

function pickExport(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const entry of value) {
      const picked = pickExport(entry)
      if (picked !== undefined) return picked
    }
    return undefined
  }
  if (value !== null && typeof value === 'object') {
    // Match Node's condition order: a package's "node" condition must win over
    // its browser "default" entry when tests load a client subpath in-process.
    for (const key of ['node', 'import', 'default', 'require']) {
      if (key in value) {
        const picked = pickExport(value[key])
        if (picked !== undefined) return picked
      }
    }
  }
  return undefined
}

function resolveInstalled(specifier) {
  const parts = specifier.split('/')
  if (parts[0] !== '@deepseek-ai' || parts.length < 2) return undefined
  const packageDir = path.join(installedScope, parts[1])
  const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
  const subpath = parts.length === 2 ? '.' : `./${parts.slice(2).join('/')}`
  let target
  if (typeof manifest.exports === 'string' && subpath === '.') {
    target = manifest.exports
  } else if (manifest.exports && typeof manifest.exports === 'object') {
    if (subpath === '.' && ('import' in manifest.exports || 'default' in manifest.exports || 'require' in manifest.exports) && !(subpath in manifest.exports)) {
      target = pickExport(manifest.exports)
    } else if (subpath in manifest.exports) {
      target = pickExport(manifest.exports[subpath])
    } else if (subpath === '.' && '.' in manifest.exports) {
      target = pickExport(manifest.exports['.'])
    }
  }
  target ??= manifest.module ?? manifest.main ?? 'index.js'
  return pathToFileURL(path.resolve(packageDir, target)).href
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (originalError) {
      if (!specifier.startsWith('@deepseek-ai/')) throw originalError
      const url = resolveInstalled(specifier)
      if (url === undefined) throw originalError
      return { url, shortCircuit: true }
    }
  },
})
