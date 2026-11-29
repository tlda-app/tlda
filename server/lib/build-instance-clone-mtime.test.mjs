import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Config isolation before any tlda import.
const root = mkdtempSync(join(tmpdir(), 'build-instance-clone-'))
mkdirSync(join(root, 'config'))
writeFileSync(join(root, 'config', 'server.yaml'), `uploadDir: ${JSON.stringify(join(root, 'uploads'))}\n`)
process.env.TLDA_CONFIG_DIR = join(root, 'config')
const { cloneTree } = await import('./build-instance.mjs')

// The reading-refresh path seeds a build instance with the prior output by
// this clone. ensure() then judges each page SVG against the DVI by mtime, so
// a clone that restamps files re-renders pages a Lean-only save never touched.
test('a seeded build output keeps every page newer than its DVI', async t => {
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const src = join(root, 'output')
  mkdirSync(src)
  writeFileSync(join(src, 'paper.dvi'), 'dvi')
  const dvi = new Date('2026-01-01T00:00:00Z'), svg = new Date('2026-01-01T00:00:05Z')
  utimesSync(join(src, 'paper.dvi'), dvi, dvi)
  for (let page = 1; page <= 40; page++) {
    writeFileSync(join(src, `paper-page-${page}.svg`), `page ${page}`)
    utimesSync(join(src, `paper-page-${page}.svg`), svg, svg)
  }
  const dest = join(root, 'instance', 'output')
  await cloneTree(src, dest)
  const dviAfter = statSync(join(dest, 'paper.dvi')).mtimeMs
  assert.equal(dviAfter, dvi.getTime())
  const stale = Array.from({ length: 40 }, (_, i) => statSync(join(dest, `paper-page-${i + 1}.svg`)).mtimeMs).filter(m => m < dviAfter)
  assert.equal(stale.length, 0)
})
