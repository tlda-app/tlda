// Retry on a failed page. The Retry used to write a fresh reload token into the
// shared page shape, so one viewer's click reloaded that page for every viewer,
// the same defect class as the shared reload nonce removed in fd93e7ac5. Retry
// is now a URL held by the clicking viewer's page component.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as helpers from '../src/html-page-navigation-helpers.ts'
import { previewShapeUrl, retriedPreviewUrl } from '../src/hooks/docVersionReload.ts'

const { htmlPageReloadUrl } = helpers
const shared = 'https://app.test/docs/p/ch.html?x=1&_tldaReload=1'

// What one viewer's page component renders: the shared URL through that
// viewer's held and local preview URLs, then through its own Retry.
const rendered = (sharedUrl, retried = null) => retriedPreviewUrl(previewShapeUrl('shape:page-0', sharedUrl, null, new Map()), retried)

test('Retry changes only the clicking viewer\'s URL; the shared URL and other viewers stay put', () => {
  const retried = { sourceUrl: rendered(shared), url: htmlPageReloadUrl(rendered(shared), 7) }
  assert.equal(rendered(shared, retried), 'https://app.test/docs/p/ch.html?x=1&_tldaReload=7')
  assert.equal(rendered(shared), shared, 'a viewer who did not click renders the shared URL')
  assert.equal(shared, 'https://app.test/docs/p/ch.html?x=1&_tldaReload=1')
})

test('there is no store-writing Retry left to call', () => {
  assert.equal(helpers.retryHtmlPageLoad, undefined)
})

test('a later shared advance supersedes a viewer\'s Retry', () => {
  const retried = { sourceUrl: shared, url: htmlPageReloadUrl(shared, 7) }
  const rebuilt = 'https://app.test/docs/p/ch.html?x=1&_tldaReload=9'
  assert.equal(rendered(rebuilt, retried), rebuilt)
})

test('a second Retry replaces the token instead of stacking it', () => {
  const url = htmlPageReloadUrl(htmlPageReloadUrl(shared, 7), 8)
  assert.equal((url.match(/_tldaReload=/g) || []).length, 1)
  assert.match(url, /_tldaReload=8$/)
})

test('Retry applies over this viewer\'s own pending reload URL', () => {
  const local = new Map([['shape:page-0', { sourceUrl: shared, url: htmlPageReloadUrl(shared, 2) }]])
  const before = previewShapeUrl('shape:page-0', shared, null, local)
  const retried = { sourceUrl: before, url: htmlPageReloadUrl(before, 3) }
  assert.equal(retriedPreviewUrl(previewShapeUrl('shape:page-0', shared, null, local), retried), htmlPageReloadUrl(shared, 3))
})
