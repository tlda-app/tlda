import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chromium } from 'playwright'
import { isDeckDocument, servePinnedDeck } from '../../cli/lib/deck-capture.mjs'
import { deckDocPath, sha256Hex } from './deck-capture.mjs'

const RESOLVED = '<!doctype html><title>deck</title><p id="build">resolved build</p>'
const REBUILT = '<!doctype html><title>deck</title><p id="build">rebuilt while capturing</p>'

test('the deck document is matched in both spellings and nothing else', () => {
  const paths = ['/docs/p/decks/a b.html', deckDocPath('p', 'decks/a b.html')]
  assert.equal(isDeckDocument('https://h/docs/p/decks/a%20b.html?_tldaDeck=1&view=scroll', paths), true)
  assert.equal(isDeckDocument('https://h/docs/p/decks/a b.html', paths), true)
  assert.equal(isDeckDocument('https://h/docs/p/decks/a_files/figure.svg', paths), false)
  assert.equal(isDeckDocument('not a url', paths), false)
})

// A rebuild lands between resolve and capture: the server now serves new
// bytes for the deck, and the capture must still walk the bytes it resolved.
test('a deck rebuilt after resolve is still loaded as the resolved bytes', { timeout: 60_000 }, async (t) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><iframe id="clone" src="/docs/p/decks/deck.html?_tldaDeck=1&view=scroll"></iframe>')
      return
    }
    if (url.pathname === '/docs/p/decks/deck.html') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(REBUILT)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const deckPaths = ['/docs/p/decks/deck.html', deckDocPath('p', 'decks/deck.html')]
  const loaded = []
  page.on('response', async (resp) => {
    if (isDeckDocument(resp.url(), deckPaths)) loaded.push(sha256Hex(Buffer.from(await resp.body())))
  })
  await servePinnedDeck(page, { deckPaths, html: RESOLVED })
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  const frame = page.frameLocator('#clone')
  assert.equal(await frame.locator('#build').textContent(), 'resolved build')
  await page.waitForTimeout(100)
  assert.deepEqual(loaded, [sha256Hex(RESOLVED)])
})
