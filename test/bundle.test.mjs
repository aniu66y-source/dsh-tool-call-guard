import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import TYPERT, { TYPERT as namedTYPERT, buildInvocation } from '../typert.host.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function readText(name) {
  return readFile(path.join(root, name), 'utf8')
}

function unquote(value) {
  return value.replace(/^['"]|['"]$/g, '')
}

/** Read the id/name pairs from this project's simple insert-only patch. */
function parseInsertRows(yaml) {
  const rows = []
  let current
  for (const rawLine of yaml.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '')
    const id = line.match(/^\s*-\s+id:\s*(.+?)\s*$/)
    if (id) {
      current = { id: unquote(id[1]), name: undefined }
      rows.push(current)
      continue
    }
    const name = line.match(/^\s+name:\s*(.+?)\s*$/)
    if (name && current !== undefined && current.name === undefined) {
      current.name = unquote(name[1])
    }
  }
  return rows
}

test('bundle patch references the scoped package name and keeps the stable row id', async () => {
  const pkg = JSON.parse(await readText('package.json'))
  const rows = parseInsertRows(await readText('cordis.patch.yml'))
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports?.['./cordis.patch.yml'], './cordis.patch.yml')
  const row = rows.find((entry) => entry.id === 'tool-call-guard')
  assert.ok(row, 'the stable tool-call-guard row must remain present')
  assert.equal(row.name, pkg.name)
  assert.match(row.name, /^@[^/]+\//, 'the row must use the installed package name, not an unscoped short name')
})

test('manifest declares the browser half and the host typert artifact, the client registers under scoped ids, and their files ship', async () => {
  const pkg = JSON.parse(await readText('package.json'))
  assert.equal(pkg.exports?.['./client'], './client.js')
  assert.equal(pkg.exports?.['./typert'], './typert.host.js')
  for (const file of ['index.js', 'client.js', 'typert.host.js', 'src/engine.js', 'src/policy.js', 'src/stats.js']) {
    assert.equal(pkg.files?.includes(file) || pkg.files?.some((entry) => entry === 'src' && file.startsWith('src/')), true, file)
  }
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'), true)
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'), true)
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'), false, 'locale is a baseline service and needs no module inject edge')
  const clientSource = await readText('client.js')
  assert.match(clientSource, /plugins\.detail\.section/)
  assert.match(clientSource, /toolCallGuard/)
  assert.match(clientSource, /id:\s*'@aniu66y\/dsh-tool-call-guard'/, 'the browser module must register under the scoped package id')
  assert.match(clientSource, /id:\s*PACKAGE \+ '\.stats'/, 'the plugin page section must register under a package-scoped id')
  assert.equal(/require\(['"]@deepseek-ai\//.test(clientSource), false, 'the client must not load Harness Client packages as modules')
})

test('typert manifest describes the strict stats read and watch stream endpoints under the toolCallGuard namespace', () => {
  assert.equal(TYPERT, namedTYPERT)
  assert.equal(TYPERT.package, '@aniu66y/dsh-tool-call-guard')
  assert.equal(TYPERT.face, 'host')
  assert.deepEqual(TYPERT.schemas, [])
  assert.deepEqual(TYPERT.model, { services: [], events: [], objects: [] })
  assert.equal(TYPERT.invocations.length, 2)
  const [invocation, watch] = TYPERT.invocations
  assert.equal(invocation.id, '@aniu66y/dsh-tool-call-guard#toolCallGuard/stats')
  assert.equal(invocation.service, 'toolCallGuard')
  assert.equal(invocation.namespace, 'toolCallGuard')
  assert.equal(invocation.method, 'stats')
  assert.deepEqual(invocation.invocation, { kind: 'direct' })
  assert.equal(invocation.parameters.length, 1)
  assert.equal(invocation.parameters[0].name, 'args')
  assert.equal(invocation.parameters[0].wire, 'args')
  assert.equal(invocation.parameters[0].source, 'json')
  assert.equal(invocation.parameters[0].codec.mode, 'strict')
  assert.equal(invocation.parameters[0].codec.typeSymbol, '@aniu66y/dsh-tool-call-guard/typert#EndpointArgs')
  assert.equal(typeof invocation.parameters[0].codec.create, 'function')
  assert.equal(invocation.result.mode, 'strict')
  assert.equal(invocation.result.typeSymbol, '@aniu66y/dsh-tool-call-guard/typert#JsonResult')
  assert.equal(typeof invocation.result.create, 'function')
  assert.equal(typeof invocation.result.encode, 'function')
  const rebuilt = buildInvocation('@aniu66y/dsh-tool-call-guard', 'stats')
  assert.equal(rebuilt.id, invocation.id)
  assert.equal(rebuilt.service, invocation.service)
  assert.equal(rebuilt.namespace, invocation.namespace)
  assert.equal(rebuilt.method, invocation.method)
  assert.equal(rebuilt.parameters[0].codec.typeSymbol, invocation.parameters[0].codec.typeSymbol)

  // Codec behavior: args accept only plain objects; results reject cycles.
  const args = invocation.parameters[0].codec.create()
  assert.deepEqual(args.parse({}), {})
  assert.throws(() => args.parse(null), TypeError)
  assert.throws(() => args.parse([]), TypeError)
  const result = invocation.result.create()
  assert.deepEqual(result.parse({ totalBlocked: 2 }), { totalBlocked: 2 })
  const cyclic = {}
  cyclic.self = cyclic
  assert.throws(() => invocation.result.encode(cyclic), TypeError)

  // The live count uses the stream Remote carrier, not a custom forwarded event.
  assert.equal(watch.id, '@aniu66y/dsh-tool-call-guard#toolCallGuard/watch')
  assert.equal(watch.service, 'toolCallGuard')
  assert.equal(watch.namespace, 'toolCallGuard')
  assert.equal(watch.method, 'watch')
  assert.equal(watch.mode, 'stream')
  assert.deepEqual(watch.invocation, { kind: 'direct' })
  assert.deepEqual(watch.cancellation, { parameter: 'signal' })
  assert.equal(watch.parameters.length, 1)
  assert.equal(watch.parameters[0].name, 'args')
  assert.equal(watch.parameters[0].codec.mode, 'strict')
  assert.equal(typeof watch.parameters[0].codec.create, 'function')
  assert.equal(watch.result.mode, 'strict')
  assert.equal(typeof watch.result.encode, 'function')
  const rebuiltWatch = buildInvocation('@aniu66y/dsh-tool-call-guard', 'watch', { mode: 'stream', cancellation: true })
  assert.equal(rebuiltWatch.id, watch.id)
  assert.equal(rebuiltWatch.mode, 'stream')
  assert.deepEqual(rebuiltWatch.cancellation, { parameter: 'signal' })
  const plain = buildInvocation('@aniu66y/dsh-tool-call-guard', 'stats')
  assert.equal('mode' in plain, false)
  assert.equal('cancellation' in plain, false)
})
