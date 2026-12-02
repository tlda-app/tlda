// Run against a production build (dist/) with Playwright's Chromium.
//
// Skip, 2026-12-02: a "Post to course site" control on the deck he is viewing,
// next to Index in the panel header, and "please don't create something
// disruptive": nothing shows unless he may post, one click only asks, the
// second posts, and the outcome sits in the same place.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { mountAgentsPanel } from './helpers/fleet-panel-browser.mjs'

async function mount(t, { allowed, statuses = [] }) {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const { page } = await mountAgentsPanel(t, browser, {})
  const requests = []
  let poll = 0
  await page.route('**/api/projects/panel-control/course-site-post**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    requests.push(`${request.method()} ${path.replace('/api/projects/panel-control/course-site-post', '') || '/'}`)
    if (!allowed) return route.fulfill({ status: 401, json: { error: 'Unauthorized' } })
    if (request.method() === 'POST') return route.fulfill({ json: { job: 'job-1', daemon: 'mini:testing' } })
    if (path.endsWith('/job-1')) return route.fulfill({ json: statuses[Math.min(poll++, statuses.length - 1)] })
    return route.fulfill({ json: { available: true, daemon: 'mini:testing' } })
  })
  // The control asks on mount, which the helper's load has already done: load again with the route in place.
  await page.reload()
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: true } })))
  await page.locator('.doc-panel-open a.doc-panel-tab--index').waitFor()
  await page.waitForTimeout(800)
  return { page, requests }
}

test('a viewer who may not post sees no Post control', async t => {
  const { page, requests } = await mount(t, { allowed: false })
  assert.equal(await page.locator('.doc-panel-tab--post').count(), 0)
  assert.deepEqual(requests, ['GET /'], 'it asked once, and posted nothing')
})

test('one click only asks; the second posts once and the outcome shows in place', async t => {
  const { page, requests } = await mount(t, { allowed: true, statuses: [
    { project: 'panel-control', state: 'deploying', finishedAt: null },
    { project: 'panel-control', state: 'live', finishedAt: 1, line: 'LIVE: abc1234 deployed, run https://github.com/e/e/actions/runs/1',
      pages: ['https://example.github.io/static/book/decks/panel-control.html'], runUrl: 'https://github.com/e/e/actions/runs/1',
      rows: ['Dec 1: Why Was It So Hard to Prove Smoking Causes Cancer?'] },
  ] })
  const post = page.locator('.doc-panel-open .doc-panel-tab--post')
  assert.equal(await post.textContent(), 'Post')
  await post.click()
  assert.equal(await post.textContent(), 'Post to course site?')
  await page.waitForTimeout(1000)
  assert.ok(!requests.some(r => r.startsWith('POST')), 'one click posts nothing')
  await post.click()
  await page.locator('.doc-panel-open .doc-panel-tab--post-running').waitFor()
  const live = page.locator('.doc-panel-open a.doc-panel-tab--post-live')
  await live.waitFor({ timeout: 15000 })
  assert.equal(await live.textContent(), 'LIVE ↗')
  assert.equal(await live.getAttribute('href'), 'https://example.github.io/static/book/decks/panel-control.html')
  assert.match(await live.getAttribute('title'), /Dec 1: Why Was It So Hard/)
  assert.equal(requests.filter(r => r.startsWith('POST')).length, 1)
})

test('NOT LIVE links the Pages run and gives the reason', async t => {
  const { page } = await mount(t, { allowed: true, statuses: [
    { project: 'panel-control', state: 'not-live', finishedAt: 1, line: 'NOT LIVE: the Pages deploy for abc1234 ended "failure", run https://github.com/e/e/actions/runs/9',
      runUrl: 'https://github.com/e/e/actions/runs/9' },
  ] })
  const post = page.locator('.doc-panel-open .doc-panel-tab--post')
  await post.click(); await post.click()
  const failed = page.locator('.doc-panel-open a.doc-panel-tab--post-failed')
  await failed.waitFor({ timeout: 15000 })
  assert.equal(await failed.textContent(), 'NOT LIVE ↗')
  assert.equal(await failed.getAttribute('href'), 'https://github.com/e/e/actions/runs/9')
  assert.match(await failed.getAttribute('title'), /ended "failure"/)
})
