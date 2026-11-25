// Run against an inactive, multi-version TeX copy with its first manuscript page visible.
// node tests/historical-tex-placement.browser.mjs 'http://localhost:5173/?project=...'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'

export async function verifyHistoryPlacement(page) {
  const stamps = page.locator('.version-stamp-entry')
  const hashAt = async index => (await stamps.nth(index).getAttribute('title')).split(' ')[0]
  const first = await hashAt(1)
  const second = await hashAt(2)
  const origin = hash => {
    const editor = window.__tldraw_editor__
    const firstPage = editor.getCurrentPageShapes().find(s => s.props.compareHash7 === hash && s.props.pageIndex === 0)
    return firstPage && { x: firstPage.x, y: firstPage.y }
  }

  await stamps.nth(1).click()
  try {
    await page.waitForFunction(origin, first)
    const initial = await page.evaluate(origin, first)
    const moved = { x: initial.x + 110, y: initial.y + 145 }
    // Use the same tldraw handle updates as a horizontal drag followed by a vertical drag.
    for (const [dx, dy] of [[110, 0], [0, 145]]) {
      await page.evaluate(({ first, dx, dy }) => {
        const editor = window.__tldraw_editor__
        const handle = editor.getShape('shape:shadow-col-handle-' + first)
        editor.updateShape({ id: handle.id, type: handle.type, x: handle.x + dx, y: handle.y + dy })
      }, { first, dx, dy })
      await page.waitForFunction(({ first, x, y }) => {
        return window.__tldraw_editor__.getCurrentPageShapes().some(s =>
          s.props.compareHash7 === first && s.props.pageIndex === 0 && s.x === x && s.y === y)
      }, { first, x: moved.x, y: dy === 0 ? initial.y : moved.y })
    }
    await stamps.nth(2).click()
    await page.waitForFunction(origin, second)
    assert.deepEqual(await page.evaluate(origin, second), moved)
    await page.getByTitle('Re-align columns to viewport center').click()
    await page.waitForFunction(({ second, moved }) =>
      window.__tldraw_editor__.getCurrentPageShapes().some(s =>
        s.props.compareHash7 === second && s.props.pageIndex === 0 && s.x === moved.x && s.y !== moved.y),
    { second, moved })
  } finally {
    await page.getByTitle('Close history').click()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Supply the URL of the inactive TeX copy to test')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(process.argv[2])
    await verifyHistoryPlacement(page)
  } finally {
    await browser.close()
  }
}
