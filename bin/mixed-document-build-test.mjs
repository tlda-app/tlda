#!/usr/bin/env node
// Peer documents in one project build, with real compilers: a Quarto deck, a
// Markdown note and a TeX paper. Asserts both built documents build with one
// completion; a deck-only edit carries the paper forward; a paper edit
// recompiles it; a broken paper leaves the build partial with the deck
// published and the previous paper kept.
//
//   env -u FLEET_ID node bin/mixed-document-build-test.mjs [tree]
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repo = process.argv[2] || new URL('..', import.meta.url).pathname
const imp = p => import(join(repo, p))
const store = await imp('server/lib/project-store.mjs')
const { initSyncRooms } = await imp('server/lib/sync-rooms.mjs')
const runner = await imp('server/lib/build-runner.mjs')
const { buildDocument } = await imp('server/lib/build-document.mjs')

const root = mkdtempSync(join(tmpdir(), 'mixed-'))
await store.initProjectStore(root)
initSyncRooms(root)
const name = 'mixed'
store.createProject({ name, title: name, mainFile: 'deck.qmd', format: 'qmd', documentRoots: [
  { path: 'deck.qmd', format: 'qmd' }, { path: 'notes/wire.md', format: 'markdown' }, { path: 'notes/paper.tex', format: 'svg' },
] })
const src = store.sourceDir(name)
mkdirSync(join(src, 'notes'), { recursive: true })
writeFileSync(join(src, 'deck.qmd'), '---\ntitle: Deck\nformat: revealjs\n---\n\n## One\n\nFirst.\n')
writeFileSync(join(src, 'notes/wire.md'), '# Wire\n\nnote\n')
const TEX = body => `\\documentclass{article}\\begin{document}\\section{Paper}${body}\\end{document}\n`
writeFileSync(join(src, 'notes/paper.tex'), TEX('One page.'))

const events = []
const direct = runner.getBuildReporter()
const recorder = new Proxy(direct, { get(t, prop) {
  const fn = t[prop]; if (typeof fn !== 'function') return fn
  if (prop === 'recordRevisionPhase') return async (...a) => { events.push([prop, a]); return null }
  return (...a) => { events.push([prop, a]); return fn.apply(t, a) }
} })
runner.setBuildReporter(recorder)
const logs = []
async function build(changed, seq) {
  events.length = 0; logs.length = 0
  const project = await store.readProject(name)
  const result = await buildDocument(project, {
    name, sourceRevision: 'b'.repeat(40), acceptSeq: seq, projectDir: src, outputDir: store.outputDir(name),
    ordinaryRoots: ['deck.qmd'], liveRootsToCompile: null, liveRoots: null, scopeChangedFiles: changed,
    reporter: recorder, log: line => logs.push(String(line)),
  })
  // The build's own log is where the documents' lines go (withBuildLog).
  const logFile = join(store.projectDir(name), 'build.log')
  if (existsSync(logFile)) logs.push(...readFileSync(logFile, 'utf8').split('\n'))
  return { result, record: await store.readProject(name), out: readdirSync(store.outputDir(name)) }
}

// 1. A full build: the deck and the TeX paper both build; one completion.
let r = await build(null, 1)
assert.equal(r.result.ok, true, `first build ok: ${r.result.error}`)
assert.equal(r.record.renderedFormat, 'slides')
assert.deepEqual(r.record.otherTexTargets, [{ texBase: 'paper', mainFile: 'notes/paper.tex', pages: 1 }])
assert.ok(r.out.includes('paper.dvi') && r.out.includes('build.stamp') && r.out.includes('deck.html'), r.out.join(' '))
assert.equal(events.filter(e => e[0] === 'emitBuildComplete').length, 1, 'one completion')
console.log('1 full build: deck + paper built, one completion', events.map(e => e[0]).join(','))

// 2. A deck-only change carries the paper forward without recompiling.
writeFileSync(join(src, 'deck.qmd'), '---\ntitle: Deck\nformat: revealjs\n---\n\n## One\n\nFirst, edited.\n')
r = await build(['deck.qmd'], 2)
assert.equal(r.result.ok, true)
assert.ok(logs.some(l => /notes\/paper\.tex: unchanged, previous build carried forward/.test(l)), logs.join('\n'))
assert.ok(r.out.includes('paper.dvi'), 'paper.dvi carried forward')
assert.deepEqual(r.record.otherTexTargets.map(t => t.pages), [1])
console.log('2 deck edit: paper carried forward')

// 3. A paper change recompiles it (two pages now).
writeFileSync(join(src, 'notes/paper.tex'), TEX('One.\\newpage Two.'))
r = await build(['notes/paper.tex'], 3)
assert.equal(r.result.ok, true)
assert.ok(logs.some(l => /notes\/paper\.tex \(2 pages\): built/.test(l)), logs.join('\n'))
assert.deepEqual(r.record.otherTexTargets.map(t => t.pages), [2])
console.log('3 paper edit: recompiled, 2 pages')

// 4. A broken paper: partial, the deck still published, the paper's previous build kept.
writeFileSync(join(src, 'notes/paper.tex'), '\\documentclass{article}\\begin{document}\\undefinedcommandhere\\end{document}\n')
r = await build(['notes/paper.tex'], 4)
assert.equal(r.result.ok, false)
assert.match(r.result.error || '', /notes\/paper\.tex/)
assert.equal(r.record.buildStatus, 'partial')
assert.ok(r.out.includes('deck.html'), 'deck published')
assert.ok(r.out.includes('paper.dvi'), 'previous paper build kept')
console.log('4 broken paper: partial, deck published, previous paper kept; error:', (r.result.error || '').slice(0, 120))
runner.setBuildReporter(null)
process.exit(0)
