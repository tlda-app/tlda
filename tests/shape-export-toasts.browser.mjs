#!/usr/bin/env node
// An agent's screenshot of a chat, inbox, search or page shape must not crash
// the app, and a toast must still show on the live canvas.
//
// tldraw exports a shape that has no toSvg by calling its component() in a
// React root of its own (exportToSvg's createRoot), which carries none of
// <Tldraw>'s UI providers. ScreenshotCapture exports the canvas that way for
// every `screenshot` request. The chat, inbox and search shapes, and every
// page shape through DocumentDownloadButton, called tldraw's useToasts, which
// throws outside a ToastsProvider; the app's shape boundary reported the throw
// and the app took the screen: "Something went wrong / Shape fleet-chat
// crashed: useToasts must be used within a ToastsProvider".
//
// Runs against the real app served by `tlda-dev serve --loopback`, on a project
// that preview serves, sending the request the MCP `screenshot` tool sends
// (`POST /api/projects/:name/signal`, key `signal:screenshot-request`). Not part
// of the node suite, since it needs a running preview:
//
//   node cli/tlda-dev.mjs serve start --loopback --heap-mib 6144 --state-dir DIR
//   node tests/shape-export-toasts.browser.mjs --url http://127.0.0.1:PORT --project NAME
//
// The browser opens with `name=export-tester`, an isolated test identity.

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : fallback
}

const url = arg('--url')
const project = arg('--project')
if (!url || !project) {
  console.error('usage: shape-export-toasts.browser.mjs --url URL --project NAME')
  process.exit(2)
}

// Each shape type whose component reaches a toast and that a project canvas holds.
const TYPES = ['fleet-chat', 'fleet-inbox', 'fleet-search', 'html-page']
const CRASH = /Shape [\w-]+ crashed: [^\n]*/

async function openProject(browser) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  await page.goto(`${url}/?project=${encodeURIComponent(project)}&name=export-tester`)
  await page.waitForFunction(() => !!window.__tldraw_editor__, null, { timeout: 60_000 })
  // The fleet shapes mount after the document; the screenshot handler claims a
  // request only once the signal room is connected.
  await page.waitForFunction(() => window.__tldraw_editor__.getCurrentPageShapes().some(s => s.type === 'fleet-chat'), null, { timeout: 60_000 })
  await page.waitForTimeout(3_000)
  return page
}

async function requestScreenshot(type) {
  const response = await fetch(`${url}/api/projects/${encodeURIComponent(project)}/signal`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'signal:screenshot-request', timestamp: Date.now(), shapeTypes: [type] }),
  })
  if (!response.ok) throw new Error(`signal POST for ${type} answered ${response.status}: ${await response.text()}`)
}

const browser = await chromium.launch()
let failures = 0
try {
  for (const type of TYPES) {
    const page = await openProject(browser)
    const present = await page.evaluate(t => window.__tldraw_editor__.getCurrentPageShapes().filter(s => s.type === t).length, type)
    if (!present) {
      failures++
      console.log(`FAIL screenshot ${type}: the project canvas holds no ${type} shape, so this request measures nothing`)
      await page.close()
      continue
    }
    const captured = page.waitForEvent('console', { predicate: m => m.text().includes('[ScreenshotCapture] Captured'), timeout: 30_000 })
      .then(m => m.text()).catch(() => null)
    await requestScreenshot(type)
    const capturedText = await captured
    await page.waitForTimeout(1_000)
    const body = await page.innerText('body')
    const crash = body.match(CRASH)?.[0]
    if (crash) {
      failures++
      console.log(`FAIL screenshot ${type} (${present} on canvas): app error screen "${body.includes('Something went wrong') ? 'Something went wrong / ' : ''}${crash}"`)
    } else if (!capturedText) {
      failures++
      console.log(`FAIL screenshot ${type} (${present} on canvas): no crash, but no capture was logged within 30 s`)
    } else {
      console.log(`ok   screenshot ${type} (${present} on canvas): ${capturedText}, no error screen`)
    }
    await page.close()
  }

  // Where a provider exists, the toast still shows: a refused download from
  // the page shape's button on the live canvas.
  const page = await openProject(browser)
  const refusal = 'export-tester: download refused'
  await page.route(/\/source\/.*download=1/, route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: refusal }) }))
  const clicked = await page.evaluate(() => {
    const button = document.querySelector('[data-shape-type="html-page"] .document-download-button')
    button?.click()
    return !!button
  })
  if (!clicked) {
    failures++
    console.log('FAIL toast on the live canvas: no html-page download button was mounted')
  } else {
    try {
      await page.getByText(refusal).waitFor({ timeout: 10_000 })
      console.log(`ok   toast on the live canvas: "${refusal}" shown`)
    } catch {
      failures++
      console.log(`FAIL toast on the live canvas: "${refusal}" did not appear within 10 s`)
    }
  }
  await page.close()
} finally {
  await browser.close()
}
console.log(`${failures ? 'FAILED' : 'passed'}: ${failures} failure(s)`)
process.exit(failures ? 1 : 0)
