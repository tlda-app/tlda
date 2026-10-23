// A right-click on one of our links must reach the browser; a right-click on
// anything else must still reach tldraw's canvas menu. The counterfactual that
// matters is the second case: a helper that surrendered every right-click would
// pass the link tests and silently remove the canvas menu.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowNativeLinkContextMenu, nativeLinkTarget } from '../src/nativeLinkContextMenu.ts'

// Minimal stand-ins for the only DOM capability the helper uses. Real anchors
// resolve `href` to an absolute URL and report '' when the attribute is absent,
// which is the distinction the helper depends on, so these model that.
function el({ tag = 'div', href = null, parent = null } = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    href: href === null ? '' : href,
    parent,
    closest(sel) {
      let cur = node
      while (cur) {
        if (sel === 'a' && cur.tagName === 'A') return cur
        cur = cur.parent
      }
      return null
    },
  }
  return node
}

function evt(target) {
  let stopped = 0
  return { target, stopPropagation: () => { stopped += 1 }, stopped: () => stopped }
}

test('a right-click on a link is surrendered to the browser', () => {
  const e = evt(el({ tag: 'a', href: 'https://example.com/doc' }))
  assert.equal(allowNativeLinkContextMenu(e), true)
  assert.equal(e.stopped(), 1, 'propagation must stop so the canvas trigger never sees it')
})

test('a nested child inside a link is surrendered too', () => {
  const anchor = el({ tag: 'a', href: 'https://example.com/doc' })
  const span = el({ tag: 'span', parent: anchor })
  const deep = el({ tag: 'code', parent: span })
  assert.equal(allowNativeLinkContextMenu(evt(deep)), true)
})

test('an internal href is a link like any other', () => {
  const e = evt(el({ tag: 'a', href: 'https://tlda.example.net/docs/x/index.html' }))
  assert.equal(allowNativeLinkContextMenu(e), true)
})

// The positive control. This is the case a careless fix breaks.
test('a right-click on non-link canvas content is left to tldraw', () => {
  const e = evt(el({ tag: 'div' }))
  assert.equal(allowNativeLinkContextMenu(e), false)
  assert.equal(e.stopped(), 0, 'the canvas menu must still receive the event')
})

test('an anchor with no href attribute has no native menu to restore', () => {
  // `<a>` used purely as a click target: the browser offers no link actions,
  // so surrendering the event would remove the canvas menu for nothing.
  const e = evt(el({ tag: 'a' }))
  assert.equal(allowNativeLinkContextMenu(e), false)
  assert.equal(e.stopped(), 0)
})

test('href="" is a link to the current page and qualifies', () => {
  // The check reads the RESOLVED href. A present-but-empty attribute resolves
  // against the document to the current URL, so the property is non-empty and
  // the browser does offer link actions. Pinned because the distinction
  // between "absent attribute" and "empty attribute" is invisible in the
  // property and easy to describe wrongly.
  const e = evt(el({ tag: 'a', href: 'https://tlda.example.net/current-page' }))
  assert.equal(allowNativeLinkContextMenu(e), true)
})

test('a target that is not an element is ignored rather than throwing', () => {
  assert.equal(nativeLinkTarget(null), null)
  assert.equal(nativeLinkTarget(undefined), null)
  assert.equal(nativeLinkTarget({}), null)
  assert.equal(allowNativeLinkContextMenu(evt(null)), false)
})

test('the helper never prevents the default action', () => {
  // preventDefault is what suppresses the native menu, so the helper must not
  // even be given the chance: an event without the method must still work.
  const anchor = el({ tag: 'a', href: 'https://example.com/x' })
  const e = { target: anchor, stopPropagation: () => {} }
  assert.equal(allowNativeLinkContextMenu(e), true)
})
