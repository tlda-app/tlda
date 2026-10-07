import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PRIMARY_BOOK_OWNER, bookNeighboursForMember, boundProjectSet, primaryManifestError, resolveBookMember, servedMemberTitle } from './book-collections.mjs'
import { setProjectPathOverride } from './project-store.mjs'

function record(name, { mainFile = null, roots = [], archived = false, built = null, created = '2026-09-01T00:00:00.000Z' } = {}) {
  return {
    name,
    title: name,
    mainFile,
    documentRoots: roots.map(path => ({ path, format: 'qmd' })),
    ...(archived && { archived: true }),
    ...(built && { lastBuild: built, lastBuildSuccess: built }),
    createdAt: created,
  }
}

const ITEM = 'chapters/chapter-sampling.qmd'

test('legacy ladder without a registry: candidate name or the honest miss', () => {
  const records = new Map([
    ['chapter-sampling', record('chapter-sampling', { mainFile: ITEM })],
    ['stray', record('stray', { mainFile: 'chapters/other.qmd' })],
  ])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records, boundProjects: null }).state, 'linked')
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records, boundProjects: null }).name, 'chapter-sampling')
  assert.equal(
    resolveBookMember('chapters/chapter-missing.qmd', { owner: 'book', records, boundProjects: null }).state,
    'no-project',
  )
  const mismatch = new Map([['chapter-sampling', record('chapter-sampling', { mainFile: 'chapters/other.qmd' })]])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: mismatch, boundProjects: null }).state, 'root-mismatch')
})

test('a bound live chapter wins over the unbound candidate-name corpse', () => {
  // Measured live: `chapter-sampling` never built and has no checkout, while
  // `control-sampling` is bound to the same root and built. Name-only
  // resolution shows the corpse.
  const records = new Map([
    ['chapter-sampling', record('chapter-sampling', { mainFile: ITEM })],
    ['control-sampling', record('control-sampling', { mainFile: ITEM, built: '2026-10-03T19:18:57.102Z' })],
  ])
  const resolved = resolveBookMember(ITEM, {
    owner: 'qtm285-book',
    records,
    boundProjects: new Set(['control-sampling', 'qtm285-book']),
  })
  assert.equal(resolved.state, 'linked')
  assert.equal(resolved.name, 'control-sampling')
})

test('freshest build wins among bound candidates, ties break by name', () => {
  const records = new Map([
    ['b-project', record('b-project', { mainFile: ITEM, built: '2026-10-02T00:00:00.000Z' })],
    ['a-project', record('a-project', { mainFile: ITEM, built: '2026-10-04T00:00:00.000Z' })],
    ['c-project', record('c-project', { mainFile: ITEM, built: '2026-10-04T00:00:00.000Z' })],
  ])
  const boundProjects = new Set(['a-project', 'b-project', 'c-project'])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records, boundProjects }).name, 'a-project')
  const tied = new Map([
    ['c-project', record('c-project', { mainFile: ITEM, built: '2026-10-04T00:00:00.000Z' })],
    ['b-project', record('b-project', { mainFile: ITEM, built: '2026-10-04T00:00:00.000Z' })],
  ])
  assert.equal(
    resolveBookMember(ITEM, { owner: 'book', records: tied, boundProjects: new Set(['b-project', 'c-project']) }).name,
    'b-project',
  )
})

test('the owner is never its own member and archived projects never resolve', () => {
  const records = new Map([
    ['qtm285-book', record('qtm285-book', { mainFile: ITEM, built: '2026-10-05T00:00:00.000Z' })],
    ['old-chapter', record('old-chapter', { mainFile: ITEM, built: '2026-10-05T00:00:00.000Z', archived: true })],
    ['chapter-sampling', record('chapter-sampling', { mainFile: ITEM })],
  ])
  const resolved = resolveBookMember(ITEM, {
    owner: 'qtm285-book',
    records,
    boundProjects: new Set(['qtm285-book', 'old-chapter']),
  })
  // Bound set is live but nothing openable is bound here: the candidate
  // record exists and binds this root, so it reads as unbound, not linked.
  assert.equal(resolved.state, 'unbound')
  assert.equal(resolved.name, 'chapter-sampling')
})

test('a live registry with nothing bound falls back through the candidate name', () => {
  const boundProjects = new Set(['unrelated'])
  const corpse = new Map([['chapter-sampling', record('chapter-sampling', { mainFile: ITEM })]])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: corpse, boundProjects }).state, 'unbound')
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: new Map(), boundProjects }).state, 'no-project')
  const elsewhere = new Map([['chapter-sampling', record('chapter-sampling', { mainFile: 'chapters/other.qmd' })]])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: elsewhere, boundProjects }).state, 'root-mismatch')
})

test('boundProjectSet: null unless at least one binding is reported', async () => {
  const prev = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  const dir = mkdtempSync(join(tmpdir(), 'book-bindings-'))
  try {
    process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = join(dir, 'missing.json')
    assert.equal(boundProjectSet(), null)
    const empty = join(dir, 'empty.json')
    writeFileSync(empty, JSON.stringify({ version: 1, bindings: {} }))
    process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = empty
    assert.equal(boundProjectSet(), null)
    const broken = join(dir, 'broken.json')
    writeFileSync(broken, 'not json')
    process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = broken
    assert.equal(boundProjectSet(), null)
    const live = join(dir, 'live.json')
    writeFileSync(live, JSON.stringify({
      version: 1,
      bindings: {
        a: { bindingId: 'a', project: 'control-sampling', daemonKey: 'mini:testing' },
        b: { bindingId: 'b', project: 'qtm285-book', daemonKey: 'mini:testing' },
      },
    }))
    process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = live
    assert.deepEqual(boundProjectSet(), new Set(['control-sampling', 'qtm285-book']))
  } finally {
    if (prev === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PRIMARY_BOOK_OWNER is the manifest-derived owner, changed only by re-derivation', () => {
  // A change-detector on purpose: this name is derived from the canonical
  // checkout's manifest (see the comment on the constant), so a new value
  // means the book moved and the derivation must be redone — never an edit
  // to taste, and never a second carrier promoted by guess.
  assert.equal(PRIMARY_BOOK_OWNER, 'qtm285-book')
})

test('primaryManifestError fails loud only for the unreadable primary manifest', () => {
  const err = primaryManifestError({ owner: 'qtm285-book', revision: '8f89190ec1d08b1205c1309ffb4451f605d01121', config: null })
  assert.ok(err)
  assert.equal(err.owner, 'qtm285-book')
  assert.equal(err.revision, '8f89190ec1d08b1205c1309ffb4451f605d01121')
  assert.match(err.cause, /Book manifest missing from accepted revision 8f89190e/)
  // Every other shape stays silent: ordinary owners, no revision yet, and a
  // manifest that reads (even one yielding no items).
  assert.equal(primaryManifestError({ owner: 'other', revision: 'abc123', config: null }), null)
  assert.equal(primaryManifestError({ owner: 'qtm285-book', revision: null, config: null }), null)
  assert.equal(primaryManifestError({ owner: 'qtm285-book', revision: 'abc123', config: { parsed: {} } }), null)
})

test('bookNeighboursForMember: adjacency over linked members, primary first', () => {
  const book = {
    owner: 'qtm285-book',
    primary: true,
    members: [
      { item: 'chapters/a.qmd', name: 'chapter-a', state: 'linked' },
      { item: 'chapters/b.qmd', name: 'chapter-b', state: 'linked' },
      { item: 'chapters/c.qmd', name: 'chapter-c', state: 'no-project' },
      { item: 'chapters/d.qmd', name: 'chapter-d', state: 'linked' },
    ],
  }
  // Ends have one neighbour; adjacency skips the unlinked row, which has no
  // page to navigate to.
  assert.deepEqual(bookNeighboursForMember('chapter-a', [book]), { prev: null, next: 'chapter-b' })
  assert.deepEqual(bookNeighboursForMember('chapter-b', [book]), { prev: 'chapter-a', next: 'chapter-d' })
  assert.deepEqual(bookNeighboursForMember('chapter-d', [book]), { prev: 'chapter-b', next: null })
  // Unlinked and unknown members resolve to nothing, not to their neighbours.
  assert.equal(bookNeighboursForMember('chapter-c', [book]), null)
  assert.equal(bookNeighboursForMember('stray', [book]), null)
  assert.equal(bookNeighboursForMember('chapter-a', []), null)
  // A member of two collections reads the primary one; without a primary it
  // reads the first by owner name. Same rule as the client's useMemberBook.
  const carrier = {
    owner: 'aaa-carrier',
    primary: false,
    members: [
      { item: 'chapters/b.qmd', name: 'chapter-b', state: 'linked' },
      { item: 'chapters/z.qmd', name: 'chapter-z', state: 'linked' },
    ],
  }
  assert.deepEqual(bookNeighboursForMember('chapter-b', [carrier, book]), { prev: 'chapter-a', next: 'chapter-d' })
  assert.deepEqual(
    bookNeighboursForMember('chapter-b', [{ ...book, primary: false }, carrier]),
    { prev: null, next: 'chapter-z' },
  )
})

test('servedMemberTitle reads the built page title, null when there is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-titles-'))
  try {
    const built = join(dir, 'built')
    mkdirSync(join(built, 'output'), { recursive: true })
    writeFileSync(join(built, 'output', 'toc.json'), JSON.stringify([{ title: '14 Means and Markov’s Inequality', level: 'chapter', page: 1 }]))
    setProjectPathOverride('book-title-built', built)
    assert.equal(servedMemberTitle('book-title-built'), '14 Means and Markov’s Inequality')
    const unbuilt = join(dir, 'unbuilt')
    mkdirSync(join(unbuilt, 'output'), { recursive: true })
    setProjectPathOverride('book-title-unbuilt', unbuilt)
    assert.equal(servedMemberTitle('book-title-unbuilt'), null)
  } finally {
    setProjectPathOverride('book-title-built')
    setProjectPathOverride('book-title-unbuilt')
    rmSync(dir, { recursive: true, force: true })
  }
})
