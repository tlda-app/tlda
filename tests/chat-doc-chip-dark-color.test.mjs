// An attached or uploaded file chip (a.ref-chip.ref-chip-doc) takes the color
// the chat's document links take, not the browser's default link blue, which
// is unreadable on the dark chat panel. Measured in Chromium against the real
// chat stylesheet and the chip markup the chat renderer emits.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright'
import { attachmentTokenHtml } from '../src/fleet/chat-render.mjs'

test('an attached file chip is drawn in the document-link color in dark mode', async () => {
  const css = await readFile(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
  const chipHtml = attachmentTokenHtml({}, [{ type: 'file', name: 'notes.md', path: '/r/notes.md', url: '/api/file?path=%2Fr%2Fnotes.md' }], 0).html
  assert.match(chipHtml, /^<a [^>]*class="ref-chip ref-chip-doc"/)
  const browser = await chromium.launch({ headless: true, ...(process.env.TLDA_TEST_CHROMIUM ? { executablePath: process.env.TLDA_TEST_CHROMIUM } : {}) })
  try {
    const page = await browser.newPage({ colorScheme: 'dark' })
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>
      <div class="fleet-chat-shape"><span id="chip">${chipHtml}</span>
      <a id="doc" class="chat-link" href="/docs/p/a.html#L3" data-doc-url="/docs/p/a.html#L3">a.html#L3</a></div>
    </body></html>`)
    const colors = await page.evaluate(() => {
      const color = el => getComputedStyle(el).color
      const chip = document.querySelector('#chip a')
      const accent = document.createElement('span')
      accent.style.color = 'var(--accent)'
      document.querySelector('.fleet-chat-shape').append(accent)
      return { chip: color(chip), doc: color(document.querySelector('#doc')), accent: color(accent) }
    })
    assert.notEqual(colors.chip, 'rgb(0, 0, 238)', 'browser default link color')
    assert.equal(colors.chip, colors.accent)
    assert.equal(colors.chip, colors.doc)
  } finally {
    await browser.close()
  }
})
