import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bibliographyInputs, bibliographyInputsChanged, bibliographyRunReason } from './build-bibliography-decision.mjs'
import { compileLaTeX, setBuildReporter } from './build-runner.mjs'

const sha = text => createHash('sha256').update(text).digest('hex')
const oldBib = '@article{alpha2018synthetic, year = {2018}}\n'
const newBib = '@article{alpha2018synthetic, year = {2021}}\n'

test('the inputs a pass names: BibTeX .aux data and style, biblatex .bcf sources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-bib-inputs-'))
  try {
    writeFileSync(join(dir, 'refs.bib'), newBib)
    writeFileSync(join(dir, 'local.bst'), 'style')
    assert.deepEqual(bibliographyInputs({ auxText: '\\bibstyle{plain}\n\\bibdata{refs,missing}\n\\bibstyle{local}', searchDirs: ['/nowhere', dir] }),
      { files: { 'local.bst': sha('style'), 'missing.bib': null, 'plain.bst': null, 'refs.bib': sha(newBib) } })
    assert.deepEqual(bibliographyInputs({ bcfText: '<bcf:datasource type="file" datatype="bibtex" glob="false">refs.bib</bcf:datasource>', searchDirs: [dir] }),
      { files: { 'refs.bib': sha(newBib) } })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an edit to an existing entry reruns the bibliography; unchanged inputs do not', () => {
  const recorded = { files: { 'refs.bib': sha(oldBib) } }
  const current = { files: { 'refs.bib': sha(newBib) } }
  assert.equal(bibliographyInputsChanged(recorded, current), true)
  assert.equal(bibliographyInputsChanged(current, current), false)
  assert.equal(bibliographyInputsChanged(null, current), true, 'a .bbl with no record has unknown inputs')
  assert.equal(bibliographyInputsChanged(null, { files: {} }), false, 'no bibliography named, nothing to rerun')
  assert.equal(bibliographyRunReason({ hasBbl: true, logText: '', inputsChanged: true }), 'bibliography-inputs-changed')
  assert.equal(bibliographyRunReason({ hasBbl: true, logText: '', inputsChanged: false }), null)
})

// The build path itself, with controlled compiler outputs: a cached .bbl from
// the old .bib is seeded, only the .bib changes, every citation stays defined.
async function build({ seedRecord }) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bib-build-'))
  setBuildReporter({ broadcastSignal() {} })
  const srcDir = join(root, 'source'), buildDir = join(root, 'build'), cache = join(root, 'build-cache')
  for (const dir of [srcDir, buildDir, cache]) mkdirSync(dir)
  writeFileSync(join(srcDir, 'main.tex'), 'body without a preamble')
  writeFileSync(join(srcDir, 'refs.bib'), newBib)
  writeFileSync(join(cache, 'main.bbl'), 'old entries: 2018')
  if (seedRecord) writeFileSync(join(cache, 'main.bib-inputs.json'), JSON.stringify(seedRecord))
  const commands = []
  const logs = []
  await compileLaTeX({
    name: 'paper', srcDir, texDir: srcDir, buildDir, projDir: root, texBase: 'main', texPath: join(srcDir, 'main.tex'), addLog: line => logs.push(line),
    async run(command) {
      commands.push(command)
      if (command.startsWith('pdflatex ')) {
        writeFileSync(join(buildDir, 'main.aux'), '\\bibstyle{plain}\n\\bibdata{refs}\n')
        writeFileSync(join(buildDir, 'main.log'), 'Output written on main.dvi\n')
      } else if (command.includes('bibtex')) writeFileSync(join(buildDir, 'main.bbl'), 'new entries: 2021')
    },
  }).catch(() => {})
  return { root, buildDir, commands, logs }
}

for (const [name, seedRecord, reruns] of [
  ['an edited .bib reruns BibTeX over a cached .bbl', { files: { 'plain.bst': null, 'refs.bib': sha(oldBib) } }, true],
  ['a cached .bbl with no input record reruns BibTeX once', null, true],
  ['unchanged inputs keep the cached .bbl', { files: { 'plain.bst': null, 'refs.bib': sha(newBib) } }, false],
]) {
  test(name, async t => {
    const { root, buildDir, commands, logs } = await build({ seedRecord })
    t.after(() => { setBuildReporter(null); rmSync(root, { recursive: true, force: true }) })
    assert.equal(commands.some(command => command.includes('bibtex')), reruns, JSON.stringify(commands))
    assert.equal(readFileSync(join(buildDir, 'main.bbl'), 'utf8'), reruns ? 'new entries: 2021' : 'old entries: 2018')
    if (reruns) assert.ok(logs.includes('Bibliography: bibliography-inputs-changed'), JSON.stringify(logs))
    assert.ok(existsSync(join(buildDir, 'main.bib-inputs.json')))
    assert.deepEqual(JSON.parse(readFileSync(join(buildDir, 'main.bib-inputs.json'), 'utf8')), { files: { 'plain.bst': null, 'refs.bib': sha(newBib) } },
      'the record now names the inputs the .bbl reflects')
  })
}
