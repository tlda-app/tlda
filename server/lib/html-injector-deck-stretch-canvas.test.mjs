/**
 * Quarto marks a slide's lone figure `r-stretch`, and reveal sizes it to the
 * slide height left over by the rest of the slide. In the canvas strip every
 * page is pinned to its slide box, so reveal's own pass finds nothing left and
 * writes 0x0; the bridge has to put the authored size back after each move
 * reveal makes on its own, not only after the ones the bridge makes.
 *
 * Real Quarto output in a real browser: the strip is geometry, and a stub has
 * none. The host page plays the canvas's part -- it receives the extent and
 * answers with a side-by-side layout.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { promisify } from 'node:util'
import { injectSlidesBridge } from './html-injector.mjs'

const run = promisify(execFile)
const MIME = { '.html': 'text/html', '.svg': 'image/svg+xml', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }
const figure = fill => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500"><rect width="800" height="500" fill="${fill}"/><circle cx="400" cy="250" r="150" fill="#f96"/></svg>`

const HOST = file => `<!doctype html><iframe id="f" src="/deck/${file}?_tldaShape=s1&_tldaDeck=1&view=scroll" style="width:3000px;height:900px;border:0"></iframe><script>
addEventListener('message', e => {
  if (!e.data || e.data.type !== 'tlda-deck-extent') return
  const { width, height, slides } = e.data
  const rects = slides.map((s, i) => ({ index: i, x: i * (width + 100), y: 0, width, height: Math.max(height, s.contentHeight || 0) }))
  document.getElementById('f').contentWindow.postMessage({ type: 'tlda-deck-layout', layout: { rects } }, '*')
})
</script>`

const stretchBoxes = frame => frame.evaluate(() => [...document.querySelectorAll('section > img.r-stretch')].map(img => {
  const box = img.getBoundingClientRect()
  return { slide: img.closest('section').id, width: Math.round(box.width), height: Math.round(box.height) }
}))

test('lone r-stretch figures keep their size on the canvas strip and in presentation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-stretch-'))
  let server, browser
  try {
    await writeFile(join(dir, 'fig-a.svg'), figure('#9cf'))
    await writeFile(join(dir, 'fig-b.svg'), figure('#cf9'))
    await writeFile(join(dir, 'lone.qmd'), '---\ntitle: Lone figures\nformat: revealjs\n---\n\n## First\n\n![](fig-a.svg)\n\n## Second\n\n![](fig-b.svg)\n')
    await run('quarto', ['render', 'lone.qmd'], { cwd: dir })
    const bare = await readFile(join(dir, 'lone.html'), 'utf8')
    assert.equal((bare.match(/class="r-stretch"/g) || []).length, 2, 'Quarto marks both lone figures r-stretch')
    const bridged = injectSlidesBridge(bare)

    server = createServer(async (req, res) => {
      const { pathname } = new URL(req.url, 'http://x')
      const send = (body, type) => { res.setHeader('content-type', type); res.end(body) }
      if (pathname === '/') return send(HOST('lone.html'), 'text/html')
      if (pathname === '/deck/lone.html') return send(bridged, 'text/html')
      if (pathname === '/bare/lone.html') return send(bare, 'text/html')
      try {
        const file = pathname.replace(/^\/(deck|bare)\//, '')
        send(await readFile(join(dir, decodeURIComponent(file))), MIME[extname(file)] || 'application/octet-stream')
      } catch { res.statusCode = 404; res.end() }
    }).listen(0)
    const origin = `http://localhost:${server.address().port}`
    browser = await chromium.launch({ headless: true, ...(process.env.TLDA_TEST_CHROMIUM ? { executablePath: process.env.TLDA_TEST_CHROMIUM } : {}) })

    // Canvas: both figures fill the room their slide leaves, and still do after
    // reveal has moved its current page on its own.
    const canvas = await browser.newPage({ viewport: { width: 3000, height: 900 } })
    await canvas.goto(`${origin}/`)
    const deck = () => canvas.frames().find(frame => frame.url().includes('/deck/'))
    await canvas.waitForFunction(() => document.getElementById('f').contentWindow.document.querySelectorAll('.scroll-page').length >= 3)
    await canvas.waitForTimeout(1500)
    const strip = await stretchBoxes(deck())
    assert.equal(strip.length, 2)
    for (const box of strip) assert.ok(box.width > 100 && box.height > 100, `${box.slide} is ${box.width}x${box.height} on the canvas`)

    // Presentation: a deck the bridge is not in deck mode for is reveal's own.
    const presented = async path => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      await page.goto(`${origin}${path}`)
      await page.waitForTimeout(1500)
      await page.evaluate(() => Reveal.slide(1, 0, 0))
      await page.waitForTimeout(800)
      const box = await page.evaluate(() => { const r = document.querySelector('section.present > img.r-stretch').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })
      await page.close()
      return box
    }
    const own = await presented('/bare/lone.html')
    assert.ok(own[0] > 100 && own[1] > 100)
    assert.deepEqual(await presented('/deck/lone.html'), own, 'presentation sizes the figure as reveal alone does')
  } finally {
    await browser?.close()
    server?.close()
    await rm(dir, { recursive: true, force: true })
  }
})
