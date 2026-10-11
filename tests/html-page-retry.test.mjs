// Retry on a failed page. The page shape is locked, and on a served page `editor.updateShape` dropped a
// write to a locked shape, including `{ isLocked: false }` itself: the Retry button ran its handler and
// nothing happened. The fake editor below refuses exactly what was measured, so the old unlock-then-write
// fails against it and the store write does not.
import assert from 'node:assert/strict'
import test from 'node:test'
import { htmlPageReloadUrl, retryHtmlPageLoad } from '../src/html-page-navigation-helpers.ts'

function lockedPageEditor(extra = {}) {
  const records = new Map()
  const page = { id: 'shape:page-0', typeName: 'shape', type: 'html-page', isLocked: true, props: { url: 'https://app.test/docs/p/ch.html?x=1', w: 1000, h: 22000, source: 'ch.qmd' }, ...extra }
  records.set(page.id, page)
  return {
    records,
    store: {
      get: id => records.get(id),
      put: list => { for (const r of list) records.set(r.id, r) },
    },
    // tldraw's measured behaviour on a locked shape: any update, including unlocking it, is dropped.
    updateShape: partial => {
      const current = records.get(partial.id)
      if (current && current.isLocked) return
      records.set(partial.id, { ...current, ...partial, props: { ...current.props, ...(partial.props || {}) } })
    },
  }
}

// The handler as it was: unlock, then write the URL through updateShape.
function previousRetry(editor, id, now) {
  const current = editor.store.get(id)
  if (current.isLocked) editor.updateShape({ id, type: 'html-page', isLocked: false })
  editor.updateShape({ id, type: 'html-page', props: { ...current.props, url: htmlPageReloadUrl(current.props.url, now) } })
}

test('control: the previous unlock-then-updateShape leaves a locked page untouched, as measured', () => {
  const editor = lockedPageEditor()
  const before = editor.records.get('shape:page-0').props.url
  previousRetry(editor, 'shape:page-0', 1760000000000)
  assert.equal(editor.records.get('shape:page-0').props.url, before)
  assert.equal(editor.records.get('shape:page-0').isLocked, true)
})

test('retry writes the reload URL through the store on a locked page and leaves it locked', () => {
  const editor = lockedPageEditor()
  const result = retryHtmlPageLoad(editor, 'shape:page-0', '', 1760000000000)
  assert.deepEqual(result, { wrote: true })
  const after = editor.records.get('shape:page-0')
  assert.equal(after.props.url, 'https://app.test/docs/p/ch.html?x=1&_tldaReload=1760000000000')
  assert.equal(after.isLocked, true, 'the lock is left as it was')
  assert.deepEqual({ w: after.props.w, h: after.props.h, source: after.props.source }, { w: 1000, h: 22000, source: 'ch.qmd' }, 'every other prop is kept')
})

test('retry on an unlocked page behaves the same', () => {
  const editor = lockedPageEditor({ isLocked: false })
  assert.deepEqual(retryHtmlPageLoad(editor, 'shape:page-0', '', 5), { wrote: true })
  assert.match(editor.records.get('shape:page-0').props.url, /_tldaReload=5$/)
})

test('a second retry replaces the token instead of stacking it', () => {
  const editor = lockedPageEditor()
  retryHtmlPageLoad(editor, 'shape:page-0', '', 1)
  retryHtmlPageLoad(editor, 'shape:page-0', '', 2)
  const url = editor.records.get('shape:page-0').props.url
  assert.equal((url.match(/_tldaReload=/g) || []).length, 1)
  assert.match(url, /_tldaReload=2$/)
})

test('a click that cannot write says why: missing shape, another type, no URL', () => {
  const editor = lockedPageEditor()
  const missing = retryHtmlPageLoad(editor, 'shape:gone', 'https://app.test/x.html', 1)
  assert.equal(missing.wrote, false)
  assert.match(missing.reason, /store holds no shape shape:gone/)
  editor.records.set('shape:note', { id: 'shape:note', typeName: 'shape', type: 'geo', props: { url: 'https://app.test/n.html' } })
  const wrongType = retryHtmlPageLoad(editor, 'shape:note', '', 1)
  assert.equal(wrongType.wrote, false)
  assert.match(wrongType.reason, /shape:note is a geo in the store, not an html-page/)
  const empty = lockedPageEditor({ props: { url: '' } })
  const noUrl = retryHtmlPageLoad(empty, 'shape:page-0', '', 1)
  assert.equal(noUrl.wrote, false)
  assert.match(noUrl.reason, /shape:page-0 has no URL/)
  assert.equal(empty.records.get('shape:page-0').props.url, '', 'nothing was written')
})

test('the fallback URL is used when the stored shape has none', () => {
  const empty = lockedPageEditor({ props: { url: '' } })
  assert.deepEqual(retryHtmlPageLoad(empty, 'shape:page-0', 'https://app.test/fallback.html', 1), { wrote: true })
  assert.match(empty.records.get('shape:page-0').props.url, /fallback\.html\?_tldaReload=1$/)
})
