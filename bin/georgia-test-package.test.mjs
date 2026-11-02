import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planGeorgiaTestPackage, assertPostGate } from './georgia-test-package.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'georgia-pkg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const georgiaDir = join(dir, 'georgia')
  const deckOutputDir = join(dir, 'deck-out')
  const siteDir = join(dir, 'site')
  mkdirSync(join(georgiaDir, 'handoff', 'conversation'), { recursive: true })
  mkdirSync(join(georgiaDir, 'data'), { recursive: true })
  mkdirSync(join(georgiaDir, 'homework'), { recursive: true })
  writeFileSync(join(georgiaDir, 'homework', 'homework-06.qmd'), '# HW6\n')
  mkdirSync(join(deckOutputDir, 'georgia-oct29_files'), { recursive: true })
  mkdirSync(join(siteDir, 'static', 'book'), { recursive: true })
  writeFileSync(join(deckOutputDir, 'georgia-oct29.html'), '<html>deck</html>')
  writeFileSync(join(deckOutputDir, 'georgia-oct29_files', 'a.js'), 'x')
  for (const name of ['README.md', 'full-transcript-in-sequence.md', 'referenced-materials.md', 'conversation-inventory.md', 'skip-on-these-slides.md', 'manager-brief.md', 'georgia-2020-turnout-provenance.md']) {
    writeFileSync(join(georgiaDir, 'handoff', name), '# Doc\n')
  }
  writeFileSync(join(georgiaDir, 'handoff', 'georgia-2020-turnout-by-race-county.xlsx'), 'xlsx')
  writeFileSync(join(georgiaDir, 'data', 'ga_turnout_2024_county_race.csv'), 'a,b\n')
  return { georgiaDir, deckOutputDir, siteDir }
}

test('plan stages only inside the georgia-handoff package dir', t => {
  const plan = planGeorgiaTestPackage(fixture(t))
  assert.ok(plan.packageDir.endsWith(join('static', 'book', 'georgia-handoff')))
  assert.ok(plan.files.length > 0)
  for (const f of plan.files) assert.ok(f.to.startsWith(plan.packageDir), f.to)
  const kinds = new Set(plan.files.map(f => f.kind))
  assert.ok(kinds.has('copy') && kinds.has('render-md'))
  assert.ok(plan.files.some(f => f.to.endsWith(join('decks', 'georgia-oct29.html'))))
  assert.ok(plan.files.some(f => f.to.endsWith(join('handoff', 'referenced-materials.html'))))
  assert.ok(plan.files.some(f => f.to.endsWith(join('homework', 'homework-06.qmd'))))
})

test('plan stages rendered course originals when an originals dir is given', t => {
  const dirs = fixture(t)
  const originalsDir = join(dirs.georgiaDir, '..', 'originals')
  mkdirSync(join(originalsDir, 'Lecture6_files'), { recursive: true })
  writeFileSync(join(originalsDir, 'Lecture6.html'), '<html>L6</html>')
  writeFileSync(join(originalsDir, 'Lecture6_files', 'fig.svg'), 'svg')
  const plan = planGeorgiaTestPackage({ ...dirs, originalsDir })
  assert.ok(plan.files.some(f => f.to.endsWith(join('originals', 'Lecture6.html'))))
  assert.ok(plan.files.some(f => f.to.endsWith(join('originals', 'Lecture6_files', 'fig.svg'))))
  const bare = planGeorgiaTestPackage(dirs)
  assert.ok(!bare.files.some(f => f.to.includes(join('originals', ''))))
})

test('plan refuses a missing deck build output', t => {
  const dirs = fixture(t)
  assert.throws(
    () => planGeorgiaTestPackage({ ...dirs, deckOutputDir: join(dirs.deckOutputDir, 'nope') }),
    /deck.*georgia-oct29\.html.*missing/i,
  )
})

test('posting requires a checked revision', () => {
  assert.throws(() => assertPostGate({ post: true, checkedRevision: null }), /checked revision/i)
  assert.throws(() => assertPostGate({ post: true, checkedRevision: 'draft' }), /checked revision/i)
  assert.doesNotThrow(() => assertPostGate({ post: true, checkedRevision: '27a8bbbb6e6cfa09eff911bdb721b66b42cf6711' }))
  assert.doesNotThrow(() => assertPostGate({ post: false, checkedRevision: null }))
})
