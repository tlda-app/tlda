import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { injectBridge } from '../server/lib/html-injector.mjs'
import { renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'

test('Markdown fences wrap verbatim text while ordinary code keeps its line layout', async () => {
  const text = '  indented line\n\t' + 'two words '.repeat(30) + 'x'.repeat(240)
  const languages = ['markdown', 'md', 'js', '']
  const source = languages.map(lang => ['```' + lang, text, '```'].join('\n')).join('\n\n')
  const html = renderMarkdownColumnHtml({ source, title: 'Fence layout' })
  const browser = await chromium.launch(process.env.TLDA_TEST_CHROMIUM
    ? { executablePath: process.env.TLDA_TEST_CHROMIUM } : {})
  try {
    const page = await browser.newPage({ offline: true })
    for (const width of [400, 1280]) {
      await page.setViewportSize({ width, height: 900 })
      await page.setContent(html)
      const fences = await page.locator('pre').evaluateAll(blocks => blocks.map(pre => ({
        text: pre.querySelector('code').innerText,
        width: pre.clientWidth,
        scrollWidth: pre.scrollWidth,
        height: pre.clientHeight,
        overflow: getComputedStyle(pre).overflowX,
      })))
      assert.equal(fences.length, languages.length)
      for (const fence of fences) assert.equal(fence.text, text + '\n')
      for (const fence of fences.slice(0, 2)) {
        assert.equal(fence.scrollWidth, fence.width)
        assert.ok(fence.height > fences[2].height)
      }
      for (const fence of fences.slice(2)) {
        assert.ok(fence.scrollWidth > fence.width)
        assert.equal(fence.overflow, 'auto')
      }
    }
  } finally {
    await browser.close()
  }
})

test('the embedded page bridge routes only horizontal movement inside an overflowing Markdown fence', async () => {
  const browser = await chromium.launch(process.env.TLDA_TEST_CHROMIUM
    ? { executablePath: process.env.TLDA_TEST_CHROMIUM } : {})
  try {
    const page = await browser.newPage({ offline: true })
    await page.setContent('<iframe width="450" height="400"></iframe>')
    await page.evaluate(() => {
      window.wheels = []
      window.addEventListener('message', e => {
        if (e.data?.type === 'tlda-wheel') window.wheels.push([e.data.deltaX, e.data.deltaY, e.data.ctrlKey])
      })
    })
    const html = renderMarkdownColumnHtml({ title: 'Code', source: ['```js', 'x'.repeat(300), '```', '', '```', 'short', '```'].join('\n') })
    const load = markup => page.locator('iframe').evaluate((frame, html) => new Promise(resolve => {
      frame.onload = () => resolve()
      frame.srcdoc = html
    }), injectBridge(markup))
    const frame = page.frameLocator('iframe')
    const fence = frame.locator('pre').first()
    await load(html)
    await fence.hover()
    await page.mouse.wheel(5000, 0)
    const documentFrame = await (await page.locator('iframe').elementHandle()).contentFrame()
    await documentFrame.waitForFunction(() => document.querySelector('pre').scrollLeft > 0, null, { timeout: 3000 })
    const actual = await fence.evaluate(p => [p.scrollLeft, p.scrollWidth - p.clientWidth])
    assert.ok(actual[1] > 0)
    assert.equal(actual[0], actual[1])
    assert.deepEqual(await page.evaluate(() => window.wheels), [])

    const forwarded = async (dx, dy, ctrl = false) => {
      const count = await page.evaluate(() => window.wheels.length)
      if (ctrl) await page.keyboard.down('Control')
      await page.mouse.wheel(dx, dy)
      if (ctrl) await page.keyboard.up('Control')
      await page.waitForFunction(count => window.wheels.length > count, count, { timeout: 3000 })
      return page.evaluate(() => window.wheels.at(-1))
    }
    assert.deepEqual(await forwarded(60, 0), [60, 0, false], 'right edge releases camera pan')
    assert.deepEqual(await forwarded(0, 20), [0, 20, false])
    assert.deepEqual(await forwarded(0, -20, true), [0, -20, true])
    await page.keyboard.down('Shift')
    await page.mouse.wheel(0, -5000)
    await page.keyboard.up('Shift')
    await documentFrame.waitForFunction(() => document.querySelector('pre').scrollLeft === 0, null, { timeout: 3000 })
    assert.equal(await fence.evaluate(p => p.scrollLeft), 0)
    await frame.locator('pre').last().hover()
    assert.deepEqual(await forwarded(70, 0), [70, 0, false], 'short fence retains camera gestures')

    await load(html.replace('data-tlda-markdown', ''))
    await fence.hover()
    assert.deepEqual(await forwarded(80, 0), [80, 0, false], 'ordinary embedded HTML retains camera gestures')
    assert.equal(await fence.evaluate(p => p.scrollLeft), 0)
  } finally {
    await browser.close()
  }
})
