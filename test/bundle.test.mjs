import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
