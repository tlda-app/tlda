import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { inventoryPublicationHalves } from './publication-inventory.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function anOutput() {
  const output = mkdtempSync(join(tmpdir(), 'publication-inventory-'))
  mkdirSync(join(output, 'static/book'), { recursive: true })
  mkdirSync(join(output, 'app/book'), { recursive: true })
  writeFileSync(join(output, 'app/book/page.html'), '<h1>page</h1>')
  writeFileSync(join(output, 'static/index.html'), '<h1>index</h1>')
  return output
}

test('one half keeps the paths it always had', () => {
  const output = anOutput()
  const files = inventoryPublicationHalves(output, ['static'])
  assert.deepEqual(files, [{ path: 'index.html', size: 14, sha256: sha256('<h1>index</h1>') }])
})

test('a linked twin inventories as the file it points at', () => {
  const output = anOutput()
  symlinkSync('../../app/book/page.html', join(output, 'static/book/page.html'))
  const files = inventoryPublicationHalves(output, ['static'])
    .sort((a, b) => a.path.localeCompare(b.path))
  assert.deepEqual(files, [
    { path: 'book/page.html', size: 13, sha256: sha256('<h1>page</h1>') },
    { path: 'index.html', size: 14, sha256: sha256('<h1>index</h1>') },
  ])
})

test('two halves prefix every path with the half it came from', () => {
  const output = anOutput()
  symlinkSync('../../app/book/page.html', join(output, 'static/book/page.html'))
  const files = inventoryPublicationHalves(output, ['static', 'app'])
  const paths = files.map(file => file.path).sort()
  assert.deepEqual(paths, ['app/book/page.html', 'static/book/page.html', 'static/index.html'])
  const twin = files.find(file => file.path === 'static/book/page.html')
  assert.equal(twin.sha256, sha256('<h1>page</h1>'))
})

test('a dangling link fails naming the path rather than dropping the page', () => {
  const output = anOutput()
  symlinkSync('../nowhere/page.html', join(output, 'static/book/page.html'))
  assert.throws(() => inventoryPublicationHalves(output, ['static']), /book\/page\.html/)
})
