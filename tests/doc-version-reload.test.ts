import assert from 'node:assert/strict'
import test from 'node:test'
import { createDocVersionReloadObserver, previewShapeUrl } from '../src/hooks/docVersionReload'
import { retryHtmlPageLoad } from '../src/html-page-navigation-helpers'

function viewer(initial: string | null = 'A') {
  let hash = initial
  const reloads: string[] = []
  const pending: Array<string | null> = []
  const observer = createDocVersionReloadObserver({
    readHash: () => hash,
    hasMismatchedRender: () => true,
    reload: next => { reloads.push(next) },
    onPendingChange: next => { pending.push(next) },
  })
  return { observer, reloads, pending, receive(next: string | null) { hash = next; observer() } }
}

test('live updates remain the default and duplicate/null notifications do not reload', () => {
  const v = viewer()
  v.receive('A'); v.receive(null); v.receive('B'); v.receive('B')
  assert.deepEqual(v.reloads, ['B'])
  assert.deepEqual(v.pending, [])
})

test('holding keeps only the latest pending version and resumes exactly once', () => {
  const v = viewer()
  v.observer.setPaused(true)
  for (const hash of ['B', 'C', 'D', 'D']) v.receive(hash)
  assert.deepEqual(v.reloads, [])
  assert.deepEqual(v.pending, ['B', 'C', 'D'])
  assert.equal(v.observer.setPaused(false), true)
  v.observer.setPaused(false); v.receive('D')
  assert.deepEqual(v.reloads, ['D'])
  assert.equal(v.pending.at(-1), null)
  v.receive('E')
  assert.deepEqual(v.reloads, ['D', 'E'])
})

test('resuming without a newer pending version does not replace the preview', () => {
  const v = viewer()
  v.observer.setPaused(true); v.receive('A')
  assert.equal(v.observer.setPaused(false), false)
  v.observer.setPaused(true); v.receive('B'); v.receive('A')
  assert.equal(v.observer.setPaused(false), false)
  assert.deepEqual(v.reloads, [])
})

test('pausing an in-flight update queues that version for an explicit resume', () => {
  const v = viewer()
  v.receive('B')
  v.observer.setPaused(true, true)
  assert.deepEqual(v.pending, ['B'])
  assert.equal(v.observer.setPaused(false), true)
  assert.deepEqual(v.reloads, ['B', 'B'])
})

test('each view owns its hold; another view and a newly opened view stay live', () => {
  const held = viewer(), live = viewer()
  held.observer.setPaused(true)
  held.receive('B'); live.receive('B')
  assert.deepEqual(held.reloads, [])
  assert.deepEqual(live.reloads, ['B'])
  const reopened = viewer('B')
  reopened.receive('C')
  assert.deepEqual(reopened.reloads, ['C'])
})

test('the first known hash still seeds an unknown initial version without reloading', () => {
  const v = viewer(null)
  v.observer.setPaused(true); v.receive('A'); v.receive('B')
  v.observer.setPaused(false)
  assert.deepEqual(v.reloads, ['B'])
})

test('resume respects a render which already matches the latest version', () => {
  let hash = 'A'
  const reloads: string[] = []
  const observer = createDocVersionReloadObserver({ readHash: () => hash, hasMismatchedRender: () => false, reload: h => reloads.push(h) })
  observer.setPaused(true); hash = 'B'; observer()
  assert.equal(observer.setPaused(false), false)
  assert.deepEqual(reloads, [])
})

test('held iframe URLs survive another viewer writing shared replacement URLs', () => {
  const held = new Map([['deck', '/deck.html?_tldaReload=1'], ['writing', '/deck.html?_tldaWriting=1&_tldaReload=1']])
  const remote = { deck: '/deck.html?_tldaReload=3', writing: '/deck.html?_tldaWriting=1&_tldaReload=3' }
  assert.equal(previewShapeUrl('deck', remote.deck, held), '/deck.html?_tldaReload=1')
  assert.equal(previewShapeUrl('writing', remote.writing, held), '/deck.html?_tldaWriting=1&_tldaReload=1')
  assert.equal(previewShapeUrl('other', '/other.html', held), '/other.html')
  assert.equal(previewShapeUrl('deck', remote.deck, null), remote.deck)
  assert.deepEqual(remote, { deck: '/deck.html?_tldaReload=3', writing: '/deck.html?_tldaWriting=1&_tldaReload=3' })
})

test('local reload URLs do not mask a different document or change shared URLs', () => {
  const shared = '/deck.html?_tldaReload=1'
  const local = new Map([['deck', {sourceUrl: shared, url: '/deck.html?_tldaReload=2'}]])
  assert.equal(previewShapeUrl('deck', shared, null, local), '/deck.html?_tldaReload=2')
  assert.equal(shared, '/deck.html?_tldaReload=1')
  assert.equal(previewShapeUrl('deck', '/renamed.html', null, local), '/renamed.html')
  assert.equal(previewShapeUrl('deck', shared, new Map([['deck', shared]]), local), shared)
})

test('failed-page Retry supersedes an existing local override', () => {
  let shape = { id: 'deck', typeName: 'shape', type: 'html-page', props: { url: '/deck.html?_tldaReload=1' } }
  const local = new Map([['deck', { sourceUrl: shape.props.url, url: '/deck.html?_tldaReload=2' }]])
  const editor = { store: { get: () => shape, put: (records: never[]) => { shape = records[0] } } }
  assert.equal(previewShapeUrl('deck', shape.props.url, null, local), '/deck.html?_tldaReload=2')
  assert.deepEqual(retryHtmlPageLoad(editor, 'deck', shape.props.url, 3), { wrote: true })
  assert.equal(previewShapeUrl('deck', shape.props.url, null, local), '/deck.html?_tldaReload=3')
})

test('a source-only Markdown publication URL supersedes a local override without a sentinel', () => {
  const local = new Map([['notes', { sourceUrl: '/notes.html?_tldaReload=1', url: '/notes.html?_tldaReload=2' }]])
  assert.equal(previewShapeUrl('notes', '/notes.html?_tldaReload=3', null, local), '/notes.html?_tldaReload=3')
  assert.equal(previewShapeUrl('notes', '/notes.html?_tldaReload=3', new Map([['notes', '/notes.html?_tldaReload=2']]), local), '/notes.html?_tldaReload=2')
})

test('switching projects discards the old held update and starts the next project live', () => {
  const oldProject = viewer('old-A')
  oldProject.observer.setPaused(true); oldProject.receive('old-B')
  oldProject.observer.dispose()
  const nextProject = viewer('next-A')
  oldProject.receive('old-C')
  assert.equal(oldProject.observer.setPaused(false), false)
  nextProject.receive('next-B')
  assert.deepEqual(oldProject.reloads, [])
  assert.deepEqual(oldProject.pending, ['old-B'])
  assert.deepEqual(nextProject.reloads, ['next-B'])
})

test('unmounting while held ignores later remote events without publishing pending state', () => {
  const v = viewer()
  v.observer.setPaused(true); v.receive('B')
  v.observer.dispose(); v.observer.dispose()
  v.receive('C'); v.receive('D')
  assert.equal(v.observer.setPaused(false), false)
  assert.deepEqual(v.reloads, [])
  assert.deepEqual(v.pending, ['B'])
})
