import assert from 'node:assert/strict'
import test from 'node:test'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { coalesceRepeatedCarriers, bookNeighboursForMember, boundProjectSet, primaryManifestError, resolveBookMember, servedMemberTitle } from './book-collections.mjs'
import { setProjectPathOverride } from './project-store.mjs'
import { createDocumentManifest, writeDocumentManifest } from './document-manifest.mjs'

function record(name, { mainFile = null, roots = [], archived = false, built = null, created = '2026-09-01T00:00:00.000Z' } = {}) {
  return {
    name,
    title: name,
    mainFile,
    // A record declares its main file as a root, as every active record does.
    documentRoots: (roots.length ? roots : mainFile ? [mainFile] : []).map(path => ({ path, format: 'qmd' })),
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
  assert.equal(resolveBookMember(ITEM, { owner: 'chapter-sampling', records,
    boundProjects: new Set(['chapter-sampling']) }).state, 'linked',
  'a normal item manifest can establish a collection containing that same item')
  assert.equal(
    resolveBookMember('chapters/chapter-missing.qmd', { owner: 'book', records, boundProjects: null }).state,
    'no-project',
  )
  const mismatch = new Map([['chapter-sampling', record('chapter-sampling', { mainFile: 'chapters/other.qmd' })]])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: mismatch, boundProjects: null }).state, 'root-mismatch')
})

test('a newer bound test carrier cannot replace the manifest item project', () => {
  const records = new Map([
    ['chapter-sampling', record('chapter-sampling', { mainFile: ITEM, built: '2026-10-01T00:00:00Z' })],
    ['newest-test', record('newest-test', { mainFile: ITEM, built: '2026-10-12T00:00:00Z' })],
  ])
  const resolved = resolveBookMember(ITEM, {
    owner: 'qtm285-book', records,
    boundProjects: new Set(['chapter-sampling', 'newest-test']),
  })
  assert.equal(resolved.state, 'linked')
  assert.equal(resolved.name, 'chapter-sampling')
  assert.equal(resolveBookMember(ITEM, {
    owner: 'qtm285-book', records, boundProjects: new Set(['newest-test']),
  }).state, 'unbound', 'missing own binding stays visible; another binding is not authority')
  records.delete('chapter-sampling')
  assert.equal(resolveBookMember(ITEM, {
    owner: 'qtm285-book', records, boundProjects: new Set(['newest-test']),
  }).state, 'no-project')
})

test('normal item manifests establish one ordered book without a separate owner project', () => {
  const members = [
    { item: 'chapters/z.qmd', name: 'z', state: 'linked', level: 'chapter' },
    { item: 'chapters/missing.qmd', name: 'missing', state: 'no-project', level: 'chapter' },
    { item: 'chapters/a.qmd', name: 'a', state: 'linked', level: 'chapter' },
  ]
  const collections = ['aaa-test', 'a', 'z'].map(owner => ({ owner, members }))
  const [book] = coalesceRepeatedCarriers(collections)
  assert.equal(book.owner, 'z', 'first manifest item, not alphabetic or freshest test carrier')
  assert.deepEqual(book.members.map(member => member.name), ['z', 'missing', 'a'])
  assert.equal(coalesceRepeatedCarriers([...collections, { owner: 'the-book', members }], 'the-book')[0].owner, 'the-book')
  assert.equal(coalesceRepeatedCarriers([...collections, { owner: 'the-book', members }], null)[0].owner, 'z', 'with no primary named, no carrier is promoted by name')
  assert.equal(coalesceRepeatedCarriers([...collections, { owner: 'other-order', members: [...members].reverse() }]).length, 2,
    'different manifest orders remain separate; neither is silently rearranged')
})

test('a separate book carrier never substitutes for an unbound item', () => {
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
  records.get('chapter-sampling').archived = true
  assert.equal(resolveBookMember(ITEM, { records, boundProjects: null }).state, 'no-project')
})

test('a live registry with nothing bound falls back through the candidate name', () => {
  const boundProjects = new Set(['unrelated'])
  const corpse = new Map([['chapter-sampling', record('chapter-sampling', { mainFile: ITEM })]])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: corpse, boundProjects }).state, 'unbound')
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: new Map(), boundProjects }).state, 'no-project')
  const elsewhere = new Map([['chapter-sampling', record('chapter-sampling', { mainFile: 'chapters/other.qmd' })]])
  assert.equal(resolveBookMember(ITEM, { owner: 'book', records: elsewhere, boundProjects }).state, 'root-mismatch')
})

test('a closed item remains linked only through its own root-matching retained page', t => {
  const dir = mkdtempSync(join(tmpdir(), 'closed-book-item-'))
  setProjectPathOverride('chapter-sampling', dir)
  setProjectPathOverride('another-project', join(dir, 'other'))
  t.after(() => {
    setProjectPathOverride('chapter-sampling', null)
    setProjectPathOverride('another-project', null)
    rmSync(dir, { recursive: true, force: true })
  })
  const records = new Map([['chapter-sampling', record('chapter-sampling', { mainFile: ITEM })]])
  const options = { records, boundProjects: new Set(['another-project']) }
  const out = join(dir, 'output')
  mkdirSync(join(out, 'chapters'), { recursive: true })
  const page = { file: 'chapters/sampling.html', width: 1041, height: 1000, source: { file: ITEM } }
  const writeManifest = source => writeDocumentManifest(out, createDocumentManifest(
    { format: 'qmd', mainFile: ITEM }, [{ ...page, source: { file: source } }],
    { view: { kind: 'html-pages', capabilities: { presentation: true, sourceMapping: true, searchableText: true } } },
  ))
  assert.equal(resolveBookMember(ITEM, options).state, 'unbound')
  const otherOut = join(dir, 'other', 'output')
  mkdirSync(otherOut, { recursive: true })
  writeFileSync(join(otherOut, 'another.html'), '<h1>Another project</h1>')
  writeDocumentManifest(otherOut, createDocumentManifest({ format: 'qmd', mainFile: ITEM },
    [{ ...page, file: 'another.html' }],
    { view: { kind: 'html-pages', capabilities: { presentation: true, sourceMapping: true, searchableText: true } } }))
  records.set('another-project', record('another-project', { mainFile: ITEM }))
  assert.equal(resolveBookMember(ITEM, options).state, 'unbound', 'another bound project with a retained page is not this item')
  writeManifest(ITEM)
  assert.equal(resolveBookMember(ITEM, options).state, 'unbound', 'a manifest alone is not a page')
  writeFileSync(join(out, page.file), '<h1>Sampling</h1>')
  writeManifest('chapters/other.qmd')
  assert.equal(resolveBookMember(ITEM, options).state, 'unbound', 'a different root cannot stand in for this item')
  writeManifest(ITEM)
  assert.equal(resolveBookMember(ITEM, options).state, 'linked')
  records.get('chapter-sampling').archived = true
  assert.equal(resolveBookMember(ITEM, options).state, 'no-project', 'archive visibility is unchanged')
  records.get('chapter-sampling').completedBook = { book: 'book' }
  assert.equal(resolveBookMember(ITEM, { ...options, owner: 'book', primary: 'book' }).completed, true)
  assert.equal(resolveBookMember(ITEM, { ...options, owner: 'other', primary: 'book' }).state, 'no-project', 'completion does not expose archives in another collection')
  assert.equal(resolveBookMember(ITEM, { ...options, owner: 'book', primary: 'different-book' }).state, 'no-project', 'only the current primary can read its explicit completion')
  rmSync(join(out, page.file))
  assert.equal(resolveBookMember(ITEM, { ...options, owner: 'book', primary: 'book' }).state, 'no-project', 'completion does not invent a missing retained page')
  delete records.get('chapter-sampling').archived
  assert.equal(resolveBookMember(ITEM, options).state, 'unbound', 'reclaimed output is no longer readable')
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

test('the primary book is deployment configuration: a string naming a project, validated, never a name in source', () => {
  assert.equal(validateServerConfigTopLevel({ primaryBook: 'the-book' }, 'server.yaml').primaryBook, 'the-book')
  assert.equal(validateServerConfigTopLevel({}, 'server.yaml').primaryBook, undefined, 'absent is allowed: no primary')
  for (const bad of ['', '   ', 7, null, ['a']]) {
    assert.throws(() => validateServerConfigTopLevel({ primaryBook: bad }, 'server.yaml'), /primaryBook/)
  }
})

test('primaryManifestError fails loud only for the unreadable manifest of the configured primary', () => {
  const primary = 'the-book'
  const err = primaryManifestError({ owner: primary, revision: '8f89190ec1d08b1205c1309ffb4451f605d01121', config: null, primary })
  assert.ok(err)
  assert.equal(err.owner, primary)
  assert.equal(err.revision, '8f89190ec1d08b1205c1309ffb4451f605d01121')
  assert.match(err.cause, /Book manifest missing from accepted revision 8f89190e/)
  // Every other shape stays silent: ordinary owners, no revision yet, a manifest
  // that reads (even one yielding no items), and a deployment that names no primary.
  assert.equal(primaryManifestError({ owner: 'other', revision: 'abc123', config: null, primary }), null)
  assert.equal(primaryManifestError({ owner: primary, revision: null, config: null, primary }), null)
  assert.equal(primaryManifestError({ owner: primary, revision: 'abc123', config: { parsed: {} }, primary }), null)
  assert.equal(primaryManifestError({ owner: primary, revision: 'abc123', config: null, primary: null }), null, 'no primary configured, so nothing is the primary')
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

test('servedMemberTitle drops only the chapter number the item’s own render marked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-title-numbers-'))
  const member = (name, title, heading) => {
    const root = join(dir, name)
    mkdirSync(join(root, 'output', 'chapters'), { recursive: true })
    writeFileSync(join(root, 'output', 'toc.json'), JSON.stringify([{ title, level: 'chapter', page: 1 }]))
    writeFileSync(join(root, 'output', 'page-info.json'), JSON.stringify([{ file: 'chapters/item.html', title }]))
    writeFileSync(join(root, 'output', 'chapters', 'item.html'), `<html><body><header><h1 class="title">${heading}</h1></header><h1 id="later">Later</h1></body></html>`)
    setProjectPathOverride(name, root)
  }
  try {
    // Quarto's numbered chapter heading, as served for chapter-sampling.
    member('numbered', '11  Random Variables and Moments',
      '<span class="chapter-number">11</span>&nbsp; <span class="chapter-title">Random Variables and Moments</span>')
    assert.equal(servedMemberTitle('numbered'), 'Random Variables and Moments')
    // An author's own number, as served for part1-one-sample: no span, kept.
    member('authored', '1.1 Calibration', '1.1 Calibration')
    assert.equal(servedMemberTitle('authored'), '1.1 Calibration')
  } finally {
    setProjectPathOverride('numbered')
    setProjectPathOverride('authored')
    rmSync(dir, { recursive: true, force: true })
  }
})
