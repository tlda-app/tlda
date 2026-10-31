// A link in the read-only Markdown preview could not be followed at all.
// Reproduced on 2026-10-30 on both links of a Refine response Skip was
// writing: each click left the frame at `chrome-error://chromewebdata/`, while
// the same URL opened at browser top level loaded Chrome's PDF viewer. The
// frame is rendered with `srcDoc` under a sandbox that forbids navigation, and
// the document has no scripts, so the target has to come from the markup.
//
// These cases assert against a PARSED document rather than against the output
// string, because every defect pic-route-reviewer found in the three regex
// versions of this (10016037, 10016291) satisfied a string assertion while
// leaving the real document without a usable base: a base inside a comment, a
// base inside CSS text, `data-target` read as `target`, and an href-only base
// left untouched. What matters is the element the browser ends up with.
//
// In `tests/` rather than beside the source, following
// tests/shadow-overlay-deck-offset.test.tsx: `src` is the browser project,
// type-checked by `tsc -b` with `types: ["vite/client"]` and no node types, so
// `node:test`, `node:assert` and an untyped `jsdom` do not compile there. That
// is not a lint nicety -- it rejected the deploy of 480dea27a outright. `tests`
// is in the suite runner's TEST_DIRS and `src` is not, so this file is also
// actually discovered by `node bin/run-test-suite.mjs`, which the version under
// `src` never was.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { previewHtmlOpeningLinksInNewTabs } from '../src/previewLinkTarget'

// The function asks `globalThis` for the parser the browser would use; under
// Node there is none, so the test supplies the same implementation it asserts
// with. There is deliberately no non-parsing path to fall back to.
globalThis.DOMParser = new JSDOM().window.DOMParser

const LINK = '<a id="go" href="/uploads/frozen.pdf">paper and supplement supplied to Refine</a>'

function doc(head: string, body: string = `<p>${LINK}</p>`): string {
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <title>A response</title>\n${head}</head>\n<body>\n  ${body}\n</body>\n</html>`
}

// What the browser will actually have: how many base elements, and the target
// and href on the first of them.
function baseTargetOf(html: string): { count: number; target: string | null; href: string | null } {
  const parsed = new JSDOM(html).window.document
  const bases = parsed.querySelectorAll('base')
  return {
    count: bases.length,
    target: bases[0]?.getAttribute('target') ?? null,
    href: bases[0]?.getAttribute('href') ?? null,
  }
}

test('a document with no base gets one, targeted, and keeps its content', () => {
  const out = previewHtmlOpeningLinksInNewTabs(doc(''))
  assert.deepEqual(baseTargetOf(out), { count: 1, target: '_blank', href: null })
  const parsed = new JSDOM(out).window.document
  assert.equal(parsed.querySelector('a')?.getAttribute('href'), '/uploads/frozen.pdf')
  assert.equal(parsed.querySelector('title')?.textContent, 'A response')
  assert.ok(out.startsWith('<!DOCTYPE html>'), 'the doctype survives, so the preview is not in quirks mode')
})

test('an href-only base gains the target and keeps its href', () => {
  const out = previewHtmlOpeningLinksInNewTabs(doc('  <base href="https://example.org/">\n'))
  assert.deepEqual(baseTargetOf(out), { count: 1, target: '_blank', href: 'https://example.org/' })
})

test('a base that names its own target is the author’s choice', () => {
  const out = previewHtmlOpeningLinksInNewTabs(doc('  <base href="https://example.org/" target="_self">\n'))
  assert.deepEqual(baseTargetOf(out), { count: 1, target: '_self', href: 'https://example.org/' })
})

test('an empty target is no target', () => {
  const out = previewHtmlOpeningLinksInNewTabs(doc('  <base target="">\n'))
  assert.equal(baseTargetOf(out).target, '_blank')
})

test('data-target is a different attribute', () => {
  const out = previewHtmlOpeningLinksInNewTabs(doc('  <base data-target="whatever">\n'))
  const parsed = new JSDOM(out).window.document
  assert.equal(parsed.querySelector('base')?.getAttribute('target'), '_blank')
  assert.equal(parsed.querySelector('base')?.getAttribute('data-target'), 'whatever')
})

test('a base inside a comment is not an element', () => {
  const out = previewHtmlOpeningLinksInNewTabs(doc('  <!-- <base href="https://example.org/"> -->\n'))
  assert.deepEqual(baseTargetOf(out), { count: 1, target: '_blank', href: null })
})

test('a literal base tag inside CSS text is not an element', () => {
  const css = '  <style>\n    .x::after { content: "<base href=\'https://example.org/\'>"; }\n  </style>\n'
  const out = previewHtmlOpeningLinksInNewTabs(doc(css))
  assert.deepEqual(baseTargetOf(out), { count: 1, target: '_blank', href: null })
  assert.ok(new JSDOM(out).window.document.querySelector('style'), 'the stylesheet is still there')
})

test('a fragment with no head still ends up with a targeted base', () => {
  const out = previewHtmlOpeningLinksInNewTabs(`<p>${LINK}</p>`)
  assert.deepEqual(baseTargetOf(out), { count: 1, target: '_blank', href: null })
  assert.equal(new JSDOM(out).window.document.querySelector('a')?.getAttribute('href'), '/uploads/frozen.pdf')
})
