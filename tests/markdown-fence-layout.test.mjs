import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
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
