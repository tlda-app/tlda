import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test' })
for (const key of ['window', 'document', 'localStorage', 'navigator'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}
Object.assign(window, { __TLDA_CONFIG__: { database: { http: 'https://example.test' }, store: { http: 'https://example.test' } } })

const { getPref, setPref } = await import('../src/preferences')

test('motion is elastic for anyone who has not chosen', () => {
  assert.equal(getPref('source-editor-motion'), 'elastic')
})

test('a stored choice of follow or off is kept', () => {
  // A stored preference reaches getPref through the same cache setPref writes.
  setPref('source-editor-motion', 'follow')
  assert.equal(getPref('source-editor-motion'), 'follow')
  setPref('source-editor-motion', 'off')
  assert.equal(getPref('source-editor-motion'), 'off')
})
