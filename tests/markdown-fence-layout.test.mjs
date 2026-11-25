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
    await page.mouse.wheel(60, 0)
    assert.deepEqual(await forwarded(0, 20), [0, 20, false])
    assert.deepEqual(await page.evaluate(() => window.wheels), [[0, 20, false]], 'horizontal momentum at the edge stays with the fence')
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

test('a code fence wider than the screen can bring both ends of its line into view at the current zoom', async () => {
  const browser = await chromium.launch(process.env.TLDA_TEST_CHROMIUM
    ? { executablePath: process.env.TLDA_TEST_CHROMIUM } : {})
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 390, height: 600 } })
    await page.setContent('<iframe style="position:fixed;left:-205px;top:0;width:800px;height:500px;border:none"></iframe>')
    const code = '  ' + '1234567890'.repeat(40) + 'END'
    const html = renderMarkdownColumnHtml({ title: 'Narrow reader', source: ['```js', code, '```'].join('\n') })
    const iframe = page.locator('iframe')
    await iframe.evaluate((f, markup) => new Promise(resolve => { f.onload = resolve; f.srcdoc = markup }), injectBridge(html))
    const frame = await (await iframe.elementHandle()).contentFrame()
    await page.mouse.move(180, (await frame.locator('pre').boundingBox()).y + 12)
    await page.mouse.wheel(6000, 0)
    await frame.waitForFunction(() => {
      const p = document.querySelector('pre')
      return p.scrollLeft > 0 && p.scrollLeft === p.scrollWidth - p.clientWidth
    })
    const characterX = end => frame.evaluate(last => {
      const text = document.querySelector('pre code').firstChild
      const offset = last ? text.length - 2 : 0 // the renderer appends a newline
      const range = document.createRange()
      range.setStart(text, offset)
      range.setEnd(text, offset + 1)
      return window.frameElement.getBoundingClientRect().left + range.getBoundingClientRect().left
    }, end)
    const last = await characterX(true)
    assert.ok(last > 0 && last < 390)
    await page.mouse.wheel(-6000, 0)
    await frame.waitForFunction(() => document.querySelector('pre').scrollLeft === 0)
    const first = await characterX(false)
    assert.ok(first >= 0 && first < last)
    assert.equal(await frame.locator('pre code').textContent(), code + '\n')
    assert.equal((await iframe.boundingBox()).x, -205)
  } finally {
    await browser.close()
  }
})
