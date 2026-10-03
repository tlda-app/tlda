// Retained artifacts survive later builds. Run: node bin/retained-artifacts-survive-rebuilds-test.mjs
//
// The property this exists for: a workspace that selected A1 must not lose it
// when the producing branch builds A2. My first store keyed the directory on
// root and branch alone and replaced it in place, so it did -- artifact history
// overwritten by the next build. Named for the failure, and it exercises
// branches rather than describing them: every check below runs the real
// functions against a temp store root.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as art from '../server/lib/build-artifacts.mjs'

const storeRoot = mkdtempSync(join(tmpdir(), 'artifact-store-'))
const P = 'book', BR = 'chapter-a', A = 'chapters/a.qmd', B = 'chapters/b.qmd'
let failures = 0
const ok = (label, value) => { if (!value) failures += 1; console.log(`${value ? 'PASS' : 'FAIL'}  ${label}`) }
const render = text => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  mkdirSync(join(dir, 'nested'), { recursive: true })
  writeFileSync(join(dir, 'page.html'), text)
  writeFileSync(join(dir, 'nested', 'fig.svg'), `${text} figure`)
  return dir
}
const retain = (root, rev, text, lib) => art.retainArtifact({
  project: P, root, branch: BR, fromDir: render(text), sourceRevision: rev, libraryRevision: lib, storeRoot,
})
const read = (root, opts = {}) => art.readArtifact(P, root, BR, { ...opts, storeRoot })
const page = held => readFileSync(join(held.output, 'page.html'), 'utf8')

ok('nothing retained reads as absent        ', read(A) === null)

const a1 = retain(A, 'rev-a1', 'A one', 'lib-1')
const b1 = retain(B, 'rev-b1', 'B one', 'lib-1')
const a2 = retain(A, 'rev-a2', 'A two', 'lib-2')

// THE REQUIREMENT the consultant set: A1 must survive A2.
ok('A1 retrievable after A2 was built       ', page(read(A, { buildId: a1.buildId })) === 'A one')
ok('A1 keeps its own provenance             ', read(A, { buildId: a1.buildId }).provenance.sourceRevision === 'rev-a1')
ok('selection points at A2                  ', page(read(A)) === 'A two')
ok('B untouched when A rebuilt              ', page(read(B)) === 'B one' && read(B).buildId === b1.buildId)

// A SAME-REVISION rebuild must not replace the earlier build.
const a3 = retain(A, 'rev-a2', 'A two rebuilt', 'lib-2')
ok('same-revision rebuild is a NEW artifact ', a3.buildId !== a2.buildId)
ok('the earlier same-revision build survives', page(read(A, { buildId: a2.buildId })) === 'A two')
ok('selection moved to the rebuild          ', page(read(A)) === 'A two rebuilt')
ok('all three A builds retained             ', art.listRootArtifacts(P, A, BR, storeRoot).length === 3)

// The library version must not be part of identity.
ok('library version is provenance only      ', read(A, { buildId: a1.buildId }).provenance.libraryRevision === 'lib-1'
  && art.artifactDir(P, A, BR, a1.buildId, storeRoot) === a1.dir)

// The linker's view: the selected build per root, named from provenance.
ok('linker sees selected A + B by real path ', art.listArtifacts(P, BR, storeRoot)
  .map(e => `${e.root}@${e.provenance.sourceRevision}`).sort().join(' ') === 'chapters/a.qmd@rev-a2 chapters/b.qmd@rev-b1')

// Survives a restart: nothing is held in memory.
const fresh = await import(`../server/lib/build-artifacts.mjs?r=${Date.now()}`)
ok('A1 survives a module restart            ',
  readFileSync(join(fresh.readArtifact(P, A, BR, { buildId: a1.buildId, storeRoot }).output, 'page.html'), 'utf8') === 'A one')

// A broken selection must FAIL with its path, not read as "never built".
const refuses = (label, mutate, pattern) => {
  const saved = readFileSync(join(art.rootStoreDir(P, A, BR, storeRoot), 'selected.json'), 'utf8')
  mutate()
  let message = ''
  try { read(A) } catch (error) { message = error.message }
  writeFileSync(join(art.rootStoreDir(P, A, BR, storeRoot), 'selected.json'), saved)
  ok(label, pattern.test(message))
}
refuses('corrupt selection refused with path     ',
  () => writeFileSync(join(art.rootStoreDir(P, A, BR, storeRoot), 'selected.json'), 'not json'), /not valid JSON/)
refuses('selection naming no build id refused    ',
  () => writeFileSync(join(art.rootStoreDir(P, A, BR, storeRoot), 'selected.json'), '{}'), /names no build id/)
refuses('selection to missing output refused     ',
  () => writeFileSync(join(art.rootStoreDir(P, A, BR, storeRoot), 'selected.json'), JSON.stringify({ buildId: 'gone' })), /has no output at/)

// Corrupt provenance is reported, never substituted from the directory name.
writeFileSync(join(read(A, { buildId: a1.buildId }).dir, 'provenance.json'), 'not json')
let provenanceReported = false
try { read(A, { buildId: a1.buildId }) } catch (error) { provenanceReported = /not valid JSON/.test(error.message) }
ok('corrupt provenance reported, not faked  ', provenanceReported)

console.log(failures === 0 ? '\nall properties hold' : `\n${failures} FAILED`)
rmSync(storeRoot, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
