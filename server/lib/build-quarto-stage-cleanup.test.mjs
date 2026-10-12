import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildQuartoProject } from './build-quarto-project.mjs'

// A REAL render, because the leak this covers lives on the compile path.
// `build-quarto-deck.test.mjs` drives builds with `liveRootsToCompile: []` so
// no quarto runs -- which is why nothing caught this: the staging tree is only
// allocated when a root actually compiles.
function haveQuarto() {
  try { execFileSync('sh', ['-c', 'command -v quarto'], { stdio: 'ignore' }); return true } catch { return false }
}
const NEED_QUARTO = { skip: !haveQuarto() }

const stageDirs = () => readdirSync(tmpdir()).filter(name => name.startsWith('artifact-stage-'))

// Other builds on this machine allocate staging trees too, so the assertion is
// on the DELTA across this build and never on the absolute count.
test('a compiled chapter keeps source anchors and leaves no staging tree behind', NEED_QUARTO, async () => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-stage-cleanup-'))
  const projectDir = join(base, 'tree')
  mkdirSync(join(projectDir, 'chapters'), { recursive: true })
  // A book needs a home page or quarto refuses before rendering anything, and
  // that refusal reaches this test as zero leaked dirs -- a pass that measured
  // nothing. Prose only, no code chunks: this exercises staging, not knitr.
  writeFileSync(join(projectDir, '_quarto.yml'),
    'project:\n  type: book\nbook:\n  title: T\n  chapters:\n    - index.qmd\n    - chapters/c.qmd\nformat:\n  html: default\n')
  writeFileSync(join(projectDir, 'index.qmd'), '# Home\n\nHome page.\n')
  writeFileSync(join(projectDir, 'chapters/c.qmd'), '# Heading\n\nPlain prose.\n')

  const before = stageDirs()
  try {
    await buildQuartoProject('stage-cleanup', () => {}, {
      projectDir,
      outputDir: join(base, 'out'),
      storeRoot: join(base, 'store'),
      branch: 'main',
      sourceRevision: 'rev-1',
      liveRootsToCompile: ['chapters/c.qmd'],
      ordinaryRoots: ['chapters/c.qmd'],
      project: { name: 'stage-cleanup', mainFile: 'chapters/c.qmd', format: 'qmd', renderer: 'quarto' },
    })
    const leaked = stageDirs().filter(name => !before.includes(name))
    // Clean before asserting, so a failure does not also leave the tree it is
    // complaining about.
    for (const name of leaked) rmSync(join(tmpdir(), name), { recursive: true, force: true })
    assert.deepEqual(leaked, [],
      `the compile path leaked ${leaked.length} staging tree(s): ${leaked.join(', ')}`)
    const rendered = readFileSync(join(base, 'out/chapters/c.html'), 'utf8')
    assert.match(rendered, /data-source-line="1"/)
    assert.match(rendered, /data-source-line="3"/)
    assert.doesNotMatch(rendered, /<!--tlda:/)
    assert.equal(readFileSync(join(projectDir, 'chapters/c.qmd'), 'utf8'), '# Heading\n\nPlain prose.\n')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
