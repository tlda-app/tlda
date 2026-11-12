/**
 * Slides never clip and never rescale (Skip, 2026-11-11). A slide has
 * unbounded height and grows downward; nothing on it resizes to fit, neither
 * pictures nor text, so a figure is the same size on a slide with one line of
 * text as on a slide with forty.
 *
 * Quarto marks a slide's lone figure `r-stretch`, and reveal sizes it to the
 * height its slide has left: on a slide whose text passes the configured
 * height that is nothing, and the figure is drawn as a speck. The injector
 * drops the class (unstretchSlideFigures), so the figure is drawn as Quarto
 * draws it on a `.nostretch` slide.
 *
 * Real Quarto output in a real browser, on the surfaces tlda serves a deck to:
 * the canvas strip (deck mode, laid out by the shipped deckLayout -- Classroom
 * serves the same bridged bytes in the same mode), and a published deck opened
 * directly. The reference is plain Quarto with `auto-stretch: false`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { promisify } from 'node:util'
import { injectSlidesBridge } from './html-injector.mjs'

const run = promisify(execFile)
const MIME = { '.html': 'text/html', '.svg': 'image/svg+xml', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }
const figure = fill => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500"><rect width="800" height="500" fill="${fill}"/><circle cx="400" cy="250" r="150" fill="#f96"/></svg>`
const TALL_LINES = 40

const deckLayoutSource = async () => [
  (await readFile(new URL('../../shared/deck-strip.mjs', import.meta.url), 'utf8')).replace(/^export /gm, ''),
  stripTypeScriptTypes(await readFile(new URL('../../src/loaders/deckLayout.ts', import.meta.url), 'utf8'))
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, ''),
].join('\n')

// The canvas's part: lay the reported extent out with the shipped deckLayout,
// size the iframe to the strip as the shape does, and post the rects back.
const HOST = (file, layoutJs) => `<!doctype html><body style="margin:0"><iframe id="f" src="/deck/${file}?_tldaShape=s1&_tldaDeck=1&view=scroll" style="width:3000px;height:900px;border:0"></iframe><script>${layoutJs}
addEventListener('message', e => {
  if (!e.data || e.data.type !== 'tlda-deck-extent') return
  const layout = deckLayout(withMeasuredHeights(e.data.slides), { width: e.data.width, height: e.data.height })
  const f = document.getElementById('f')
  f.style.width = layout.stripWidth + 'px'
  f.style.height = layout.stripHeight + 'px'
  window.__layout = layout
  f.contentWindow.postMessage({ type: 'tlda-deck-layout', layout }, '*')
})
</script>`

// The slides that carry a figure, by id.
const figureSlides = frame => frame.evaluate(() =>
  [...document.querySelectorAll('section.slide')].filter(s => s.querySelector('img')).map(s => s.id))

// One slide's figure size in thousandths of a slide width (reveal scales a
// whole slide to its viewport, the canvas draws it 1:1, so pixels differ by
// surface and slide widths do not), and how far its content reaches past what
// the reader can see of it. On the strip that is the slide's page rect. On a
// page reveal presents itself it is the window, after the slide is made
// current and every scroller is taken to its end: content past that is
// content nobody can reach.
const measureSlide = (frame, id) => frame.evaluate(async id => {
  const section = document.getElementById(id)
  const page = section.closest('.scroll-page')
  if (!page) {
    const at = window.Reveal.getIndices(section)
    window.Reveal.slide(at.h, at.v)
    await new Promise(resolve => setTimeout(resolve, 800))
    for (const el of [document.scrollingElement, document.documentElement, document.body]) if (el) el.scrollTop = el.scrollHeight
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }
  const img = section.querySelector('img')
  const box = img.getBoundingClientRect()
  let bottom = 0
  for (const el of section.querySelectorAll('*')) {
    const r = el.getBoundingClientRect()
    if (r.height) bottom = Math.max(bottom, r.bottom)
  }
  const holder = page ? page.getBoundingClientRect().bottom : window.innerHeight
  const unit = section.getBoundingClientRect().width / 1000
  return { slide: id, width: Math.round(box.width / unit), height: Math.round(box.height / unit), past: Math.max(0, Math.round(bottom - holder)) }
}, id)

const measure = async frame => {
  const out = []
  for (const id of await figureSlides(frame)) out.push(await measureSlide(frame, id))
  return out
}

test('a figure keeps its size on a tall slide, and nothing clips, on every surface', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-tall-slide-'))
  let server, browser
  try {
    await writeFile(join(dir, 'fig-a.svg'), figure('#9cf'))
    await writeFile(join(dir, 'fig-b.svg'), figure('#cf9'))
    const lines = Array.from({ length: TALL_LINES }, (_, i) => `- line ${i + 1} of a slide that runs well past its configured height`).join('\n')
    const body = `## Short\n\n![](fig-a.svg)\n\n## Tall\n\n![](fig-b.svg)\n\n${lines}\n`
    await writeFile(join(dir, 'tall.qmd'), `---\ntitle: Tall slide\nformat: revealjs\n---\n\n${body}`)
    await writeFile(join(dir, 'ref.qmd'), `---\ntitle: Tall slide\nformat:\n  revealjs:\n    auto-stretch: false\n---\n\n${body}`)
    await run('quarto', ['render', 'tall.qmd'], { cwd: dir })
    await run('quarto', ['render', 'ref.qmd'], { cwd: dir })
    const bare = await readFile(join(dir, 'tall.html'), 'utf8')
    assert.equal((bare.match(/class="r-stretch"/g) || []).length, 2, 'Quarto marks both lone figures r-stretch: the input under test')
    const served = injectSlidesBridge(bare)
    const published = injectSlidesBridge(bare, { publication: true })
    const host = HOST('tall.html', await deckLayoutSource())

    server = createServer(async (req, res) => {
      const { pathname } = new URL(req.url, 'http://x')
      const send = (body, type) => { res.setHeader('content-type', type); res.end(body) }
      if (pathname === '/') return send(host, 'text/html')
      if (pathname === '/deck/tall.html') return send(served, 'text/html')
      if (pathname === '/published/tall.html') return send(published, 'text/html')
      try {
        const file = pathname.replace(/^\/(deck|published|ref)\//, '')
        send(await readFile(join(dir, decodeURIComponent(file))), MIME[extname(file)] || 'application/octet-stream')
      } catch { res.statusCode = 404; res.end() }
    }).listen(0)
    const origin = `http://localhost:${server.address().port}`
    browser = await chromium.launch({ headless: true, ...(process.env.TLDA_TEST_CHROMIUM ? { executablePath: process.env.TLDA_TEST_CHROMIUM } : {}) })

    // Reference: plain Quarto, figures not stretched, in reveal's own scroll
    // view so every slide is laid out at once.
    const refPage = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await refPage.goto(`${origin}/ref/ref.html?view=scroll`)
    await refPage.waitForTimeout(2000)
    const reference = await measure(refPage.mainFrame())
    assert.equal(reference.length, 2)
    assert.ok(reference[0].width > 100 && reference[0].height > 100, `reference figure is ${reference[0].width}x${reference[0].height}`)

    const surfaces = {}
    const canvas = await browser.newPage({ viewport: { width: 3000, height: 900 } })
    await canvas.goto(`${origin}/`)
    await canvas.waitForFunction(() => window.__layout, null, { timeout: 30000 })
    await canvas.waitForTimeout(2000)
    surfaces.canvas = await measure(canvas.frames().find(frame => frame.url().includes('/deck/')))

    const standalone = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await standalone.goto(`${origin}/published/tall.html`)
    await standalone.waitForTimeout(2000)
    surfaces.published = await measure(standalone.mainFrame())

    for (const [surface, slides] of Object.entries(surfaces)) {
      assert.equal(slides.length, 2, `${surface}: both figure slides`)
      const [short, tall] = slides
      assert.deepEqual([tall.width, tall.height], [short.width, short.height],
        `${surface}: the figure on the tall slide is ${tall.width}x${tall.height}, on the short one ${short.width}x${short.height}`)
      // Sizes are in thousandths of the slide width.
      assert.ok(Math.abs(short.width - reference[0].width) <= 2 && Math.abs(short.height - reference[0].height) <= 2,
        `${surface}: figure ${short.width}x${short.height} against plain Quarto's ${reference[0].width}x${reference[0].height}, nostretch`)
      for (const slide of slides) {
        assert.equal(slide.past, 0, `${surface}: ${slide.slide} content runs ${slide.past}px past the box that holds it`)
      }
    }
  } finally {
    await browser?.close()
    server?.close()
    await rm(dir, { recursive: true, force: true })
  }
})
