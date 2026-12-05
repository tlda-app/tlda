// Run against a published book with several chapters on each side of the chosen chapter.
// node tests/classroom-toc-unfold.browser.mjs <site-root-url> <chapter-file>
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [site, file] = process.argv.slice(2)
const book = new URL('static/book/tlda-manifest.json', site)
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const read = async url => {
    const response = await page.request.get(String(url))
    assert.ok(response.ok(), `${response.status()} ${url}`)
    return response.json()
  }
  const [manifest, pages, outline] = await Promise.all([
    read(book), read(new URL('page-info.json', site)), read(new URL('toc.json', site)),
  ])
  const outlined = new Set(outline.filter(h => h.anchor !== 'toc-title').map(h => pages[h.page - 1]?.file))
  const chapters = manifest.pages.filter(p => outlined.has('static/book/' + p.file))
  const current = chapters.findIndex(p => p.file === file)
  assert.ok(current >= 3 && chapters.length - current >= 4, 'Choose an interior chapter with at least three on each side')

  await page.goto(new URL('app/book/' + file, site).href, { waitUntil: 'domcontentloaded' })
  const open = page.getByRole('button', { name: 'Open table of contents' })
  const panel = page.locator('.doc-panel-open')
  const titles = panel.locator('.toc-window-neighbors')
  const count = index => titles.nth(index).locator('.toc-item').count()
  const currentTitle = panel.locator('[aria-current=page] .toc-title')
  const sections = panel.locator('.toc-window-sections .toc-title')
  await open.tap()
  await currentTitle.waitFor()
  const title = await currentTitle.innerText()
  const sectionTitles = await sections.allTextContents()
  assert.ok(sectionTitles.length > 0)
  assert.deepEqual([await count(0), await count(1)], [1, 1])
  const earlier = await titles.first().innerText()
  const later = await titles.last().innerText()
  await panel.getByRole('button', { name: /show .*earlier chapters|show previous chapter/i }).tap()
  assert.deepEqual([await count(0), await count(1)], [current, 1], 'One upward press unfolds all earlier titles')
  assert.ok((await titles.first().innerText()).endsWith(earlier))
  await panel.getByRole('button', { name: /show .*later chapters|show next chapter/i }).tap()
  assert.deepEqual([await count(0), await count(1)], [current, chapters.length - current - 1])
  assert.ok((await titles.last().innerText()).startsWith(later))
  assert.equal(await currentTitle.innerText(), title)
  assert.deepEqual(await sections.allTextContents(), sectionTitles)
  await page.touchscreen.tap(3, 400)
  await open.waitFor()
  await open.tap()
  await currentTitle.waitFor()
  assert.deepEqual([await count(0), await count(1)], [1, 1], 'Reopening restores previous, current and next')
  console.log(`${title}: ↑ showed all ${current} earlier titles, ↓ all ${chapters.length - current - 1} later titles; reopening reset both sides.`)
} finally {
  await browser.close()
}
