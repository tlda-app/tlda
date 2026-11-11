// A deck published under an earlier version of the slides bridge is served by
// the publication router with that bridge as its only one.
//
// Produced through the injector's own two publication paths
// (injectPublicationBridge's marked blocks, and preview-integration's gated
// injectSlidesBridge(publication)) with the bridge script body altered so its
// text no longer matches the current SLIDES_BRIDGE_SCRIPT.
//
// Each bridge installs one listener for the parent's `tlda-fragment-next`;
// two bridges in one page would each step the deck, so one Next would move
// two steps. One bridge in the response is one listener.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { injectPublicationBridge, injectSlidesBridge } from './html-injector.mjs'
import { createStaticPublicationRouter } from './static-publication-router.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

const RAW_DECK = [
  '<!DOCTYPE html><html><head><title>Deck</title></head>',
  '<body class="quarto-light"><div class="reveal"><div class="slides">',
  '<section id="s1"><h2>Slide 1</h2><p class="fragment">Step 1</p></section>',
  '</div></div></body></html>',
].join('\n')

const nextListeners = html => html.split("e.data.type === 'tlda-fragment-next'").length - 1

function earlierPublishedDeck(form) {
  const current = form === 'marked'
    ? injectPublicationBridge(RAW_DECK)
    : injectSlidesBridge(RAW_DECK, { publication: true })
  const older = current.replace(/\n\s*cause: typeof cause[^\n]+/, '')
  assert.notEqual(older, current, 'bridge text differs from current SLIDES_BRIDGE_SCRIPT')
  return older
}

for (const form of ['marked', 'gated']) {
  test(`a deck published under an earlier bridge (${form}) is served with its own bridge as the only one`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'old-bridge-publication-'))
    const original = earlierPublishedDeck(form)
    writeFileSync(join(dir, 'deck.html'), original, 'utf8')
    assert.equal(nextListeners(original), 1, 'the published deck carries exactly one bridge')
    const app = express()
    app.use(createStaticPublicationRouter({ dir }))
    const server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/deck.html?_tldaShape=deck&_tldaDeck=1`)
      assert.equal(response.status, 200)
      const html = await response.text()
      assert.equal(nextListeners(html), 1, 'one bridge, so one Next is one step')
      assert.equal(html, original, 'served as published')
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      removeTempDir(dir)
    }
  })
}
