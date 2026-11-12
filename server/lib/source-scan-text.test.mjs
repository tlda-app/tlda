import assert from 'node:assert/strict'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MAX_SOURCE_SCAN_BYTES, readSourceScanText } from './source-scan-text.mjs'

test('source discovery reads UTF-8 and refuses oversized files before scanning', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'source-scan-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'source.md')
  const text = '# Résumé\n' + 'a'.repeat(65525) + '🦆\n[link](other.md)'
  await writeFile(file, text)
  assert.equal(await readSourceScanText(file), text)
  const handle = await open(file, 'w')
  await handle.truncate(MAX_SOURCE_SCAN_BYTES + 1)
  await handle.close()
  await assert.rejects(readSourceScanText(file), { code: 'SOURCE_SCAN_TOO_LARGE' })
})
