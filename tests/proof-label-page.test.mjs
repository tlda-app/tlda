import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

test('label regions use the compiled page when a closing line maps to the preceding page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-label-page-'))
  try {
    const source = join(dir, 'paper.tex')
    const lookup = join(dir, 'lookup.json')
    const output = join(dir, 'proof-info.json')
    const aux = join(dir, 'paper.aux')
    writeFileSync(source, String.raw`\begin{equation}\label{eq:target}
x = y
\end{equation}
`)
    writeFileSync(lookup, JSON.stringify({ lines: {
      1: { page: 2, y: 45.8 },
      2: { page: 2, y: 73.1 },
      3: { page: 1, y: -6.1 },
    } }))
    writeFileSync(aux, String.raw`\newlabel{eq:target}{{1}{2}{}{equation.1}{}}`)
    const run = spawnSync(process.execPath, [
      new URL('../scripts/compute-proof-pairing.mjs', import.meta.url).pathname,
      source, lookup, output, aux,
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const region = JSON.parse(readFileSync(output, 'utf8')).labelRegions['eq:target']
    assert.equal(region.page, 2)
    assert.equal(region.yTop, 35.8)
    assert.equal(region.yBottom, 93.1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
