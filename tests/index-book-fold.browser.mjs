// Run against a production build (dist/) with Playwright's Chromium.
//
// Skip, 2026-12-02 (chat#11035655, iPad): "My book is already unfolded on the
// index on open. Fold would make more sense, and a bigger fold icon would be a
// bit more usable." And (chat#11036006): "might there be a button somewhere,
// e.g. the TOC, that takes us to the app index page".
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { mountAgentsPanel } from './helpers/fleet-panel-browser.mjs'

const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
const site = 'http://index.test'

const doc = name => ({ name, pages: 1, format: 'html', buildStatus: 'success', lastBuild: '2026-12-01T12:00:00.000Z' })
const book = {
  owner: 'course-book', manifestRev: 'a'.repeat(40), title: 'Course Book', primary: true,
  members: [
    { item: 'index.qmd', name: 'course-book', title: 'Index', level: 'chapter', state: 'linked' },
    { item: 'chapters/one.qmd', name: 'chapter-one', title: 'Chapter One', level: 'chapter', state: 'linked' },
    { item: 'chapters/two.qmd', name: 'chapter-two', title: 'Chapter Two', level: 'chapter', state: 'linked' },
  ],
}
const documents = Object.fromEntries(['course-book', 'chapter-one', 'chapter-two', 'lecture-dec01', 'other-project'].map(name => [name, doc(name)]))
// This week's deck is filed under the book by its parent project; it is not in the book's chapter list.
const projects = Object.keys(documents).map(name => ({ name, ...(name === 'lecture-dec01' && { pickerParent: 'course-book' }) }))

async function openIndex(t, browser, { phone }) {
  const context = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
    : { viewport: { width: 1180, height: 820 }, hasTouch: true })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const endpoint = { http: site, ws: 'ws://index.test' }
  const cfg = { name: 'index-control', store: endpoint, database: endpoint, licenseKey: '', pages: 'store', basePath: '/' }
  const html = (await readFile(join(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(cfg) + '</script>')
  await page.routeWebSocket('**/*', ws => ws.close())
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== site) return route.abort()
    const path = url.pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
    if (path === '/docs/manifest.json') return route.fulfill({ json: { documents } })
    if (path === '/api/projects/book-collections') return route.fulfill({ json: { collections: [book], errors: [] } })
    if (path === '/api/projects') return route.fulfill({ json: { projects } })
    if (path === '/api/projects/archived') return route.fulfill({ json: { projects: [] } })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && (path.startsWith('/assets/') || path === '/tlda-mark.svg')) return route.fulfill({ path: asset })
    return route.fulfill({ json: {} })
  })
  await page.goto(site + '/')
  await page.locator('.book-container-row').first().waitFor()
  return page
}

const chapters = page => page.locator('.book-child-row').count()

for (const phone of [false, true]) {
  test(`the book opens folded, and its fold is a finger-sized button (${phone ? 'phone' : 'tablet'})`, async t => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await openIndex(t, browser, { phone })
    // Let the collections re-read on load settle: it must not unfold the book either.
    await page.waitForTimeout(1500)
    assert.equal(await chapters(page), 0, 'the book starts folded')
    assert.equal(await page.locator('.project-index-row', { hasText: 'other-project' }).count(), 1, 'the projects below the book are on the page')
    assert.equal(await page.locator('.project-index-row', { hasText: 'lecture-dec01' }).count(), 0, 'the projects filed under the book fold with it')

    const fold = page.getByRole('button', { name: 'Unfold chapters' })
    const box = await fold.boundingBox()
    assert.ok(box.width >= 44 && box.height >= 44, `fold control is ${box.width}x${box.height}`)
    await fold.tap()
    assert.equal(await chapters(page), 3, 'unfolded, the chapters show in book order')
    assert.deepEqual(await page.locator('.book-child-row').evaluateAll(rows => rows.map(r => r.textContent.includes('Chapter One'))), [false, true, false])
    // Unfolded, the book lists what is filed under it (this week's work) before its chapters.
    const order = await page.locator('.project-index-row').evaluateAll(rows => rows.map(r =>
      r.classList.contains('book-container-row') ? 'book' : r.classList.contains('book-child-row') ? 'chapter' : r.textContent.includes('lecture-dec01') ? 'lecture' : 'other'))
    assert.deepEqual(order.slice(0, 5), ['book', 'lecture', 'chapter', 'chapter', 'chapter'])
    assert.equal(new URL(page.url()).search, '', 'the tap folded and did not open the book')
    await page.getByRole('button', { name: 'Fold chapters' }).tap()
    assert.equal(await chapters(page), 0)
  })

  test(`the workspace panel links home to the index (${phone ? 'phone' : 'desktop'})`, async t => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const { page } = await mountAgentsPanel(t, browser, { phone })
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: true } })))
    const link = page.locator('.doc-panel-open a.doc-panel-index')
    await link.waitFor()
    assert.equal((await link.textContent()).trim(), '← Index')
    assert.equal(await link.getAttribute('href'), '/')
    assert.ok(await link.isVisible(), 'the link is on screen')
  })
}

// Skip, 2026-12-02 (chat#11040653): the index's settings menu was "powdery, with zero
// contrast". PrefsTab's content is a `.doc-panel-content`, which the workspace panel
// ghosts to 8% unless it is inside an open panel; the index drawer was not one.
test('the index settings menu is the workspace settings panel, at full strength', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await openIndex(t, browser, { phone: false })
  await page.locator('.index-settings-btn').click()
  const drawer = page.locator('.index-settings-drawer')
  await drawer.locator('.prefs-tab').waitFor()
  assert.equal(await drawer.evaluate(el => el.classList.contains('doc-panel') && el.classList.contains('doc-panel-open')), true)
  assert.equal(await drawer.locator('.prefs-tab').evaluate(el => getComputedStyle(el).opacity), '1', 'the settings are not ghosted')
  assert.equal(await drawer.locator('.search-input').count(), 1, 'the workspace panel\'s own search box')
})
