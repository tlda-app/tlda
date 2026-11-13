// Quarto compiles `::: aside` blocks and inline `^[...]` footnotes in RevealJS
// decks to `<aside>` (or `<div class="aside">`) inside `.reveal .slides section`
// and styles `.reveal .slide aside, .reveal .slide div.aside` with
// `position: absolute; bottom: 20px`. Under tlda's unbounded-height slide
// contract, out-of-flow absolute asides collide with body text/figures near or
// past the authored slide height and are invisible to `sec.scrollHeight` in
// `deckContentHeights()` before growth, while a plain `position: relative`
// floats the aside in the middle of a short slide instead of pinning it to the
// bottom.
//
// `SLIDE_ASIDE_FLOW_STYLE` (`<style id="tlda-slide-aside-flow">`) makes visible
// non-stack slide `<section>` elements column flexboxes and gives
// `.reveal .slides section aside:not(.notes)` and `.reveal .slides section div.aside`
// `position: relative !important; margin-top: auto !important; order: 99` so
// asides pin to the bottom of short slides and sit below all body content on
// tall slides across the canvas strip (`_tldaDeck=1`), Classroom, and
// standalone/published decks while leaving speaker notes (`aside.notes`),
// `.reveal > aside.controls`, hidden slides, and chapter margin asides alone.

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { promisify } from 'node:util'
import {
  injectBridge,
  injectPublicationBridge,
  injectSlidesBridge,
} from './html-injector.mjs'

const run = promisify(execFile)
const MIME = {
  '.html': 'text/html',
  '.svg': 'image/svg+xml',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
}

const deckLayoutSource = async () => [
  (await readFile(new URL('../../shared/deck-strip.mjs', import.meta.url), 'utf8')).replace(/^export /gm, ''),
  stripTypeScriptTypes(await readFile(new URL('../../src/loaders/deckLayout.ts', import.meta.url), 'utf8'))
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, ''),
].join('\n')

const HOST = (file, layoutJs) => `<!doctype html><body style="margin:0"><iframe id="f" src="/deck/${file}?_tldaShape=s1&_tldaDeck=1&view=scroll" style="width:3000px;height:900px;border:0"></iframe><script>${layoutJs}
window.__extents = []
addEventListener('message', e => {
  if (!e.data || e.data.type !== 'tlda-deck-extent') return
  window.__lastExtent = e.data
  window.__extents.push(e.data)
  const layout = deckLayout(withMeasuredHeights(e.data.slides), { width: e.data.width, height: e.data.height })
  const f = document.getElementById('f')
  f.style.width = layout.stripWidth + 'px'
  f.style.height = layout.stripHeight + 'px'
  window.__layout = layout
  f.contentWindow.postMessage({ type: 'tlda-deck-layout', layout }, '*')
})
</script></body>`

const MINIMAL_REVEAL_HTML = `<!DOCTYPE html>
<html><head><title>Deck</title></head>
<body class="quarto-light">
<div class="reveal"><div class="slides">
<section class="slide"><h2>Slide</h2><aside><div>Aside</div></aside><aside class="notes"><p>Note</p></aside></section>
</div></div>
</body></html>`

test('injectSlidesBridge and injectPublicationBridge inject #tlda-slide-aside-flow on Reveal decks and leave chapters untouched', () => {
  const bridged = injectSlidesBridge(MINIMAL_REVEAL_HTML)
  assert.match(bridged, /<style id="tlda-slide-aside-flow">/)
  assert.match(
    bridged,
    /\.reveal \.slides section\.present:not\(\.stack\):not\(\[hidden\]\),\.reveal-viewport\.reveal-scroll \.scroll-page section:not\(\.stack\):not\(\[hidden\]\)\{display:flex!important;flex-direction:column;box-sizing:border-box\}/,
  )
  assert.match(
    bridged,
    /\.reveal \.slides section aside:not\(\.notes\),\.reveal \.slides section div\.aside\{position:relative!important;bottom:auto!important;top:auto!important;margin-top:auto!important;padding-top:0\.75em;order:99\}/,
  )
  assert.match(
    bridged,
    /\.reveal \.slides section aside:not\(\.notes\):empty,\.reveal \.slides section div\.aside:empty\{display:none;margin-top:0;padding-top:0\}/,
  )

  // Re-bridging an earlier publication replaces <!--tlda-publication-head-->
  // and delivers both SLIDE_FIGURE_OWN_SIZE_STYLE and SLIDE_ASIDE_FLOW_STYLE.
  const stalePub = MINIMAL_REVEAL_HTML.replace(
    '<head>',
    '<head><!--tlda-publication-head--><style id="old"></style><!--/tlda-publication-head-->',
  )
  const pubBridged = injectPublicationBridge(stalePub)
  assert.doesNotMatch(pubBridged, /id="old"/)
  assert.match(pubBridged, /<style id="tlda-slide-figure-own-size">/)
  assert.match(pubBridged, /<style id="tlda-slide-aside-flow">/)

  // Non-Reveal chapter documents do not receive #tlda-slide-aside-flow.
  const chapterHtml = `<!DOCTYPE html><html><head><title>Chapter</title></head><body><main><p>Body</p></main><aside id="quarto-margin-sidebar">margin</aside></body></html>`
  assert.doesNotMatch(injectBridge(chapterHtml, '/docs/course/'), /tlda-slide-aside-flow/)
  assert.doesNotMatch(injectPublicationBridge(chapterHtml), /tlda-slide-aside-flow/)
})

test('Reveal slide asides bottom-pin on short slides and flow below body content on tall slides without overlap, clipping, or height ratcheting', async t => {
  const { chromium } = await import('playwright')
  const dir = await mkdtemp(join(tmpdir(), 'tlda-deck-aside-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  await writeFile(
    join(dir, 'fig.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="180" viewBox="0 0 400 180"><rect width="400" height="180" fill="#9cf"/></svg>',
  )

  const nearFullLines = Array.from({ length: 14 }, (_, i) => `- Near-full bullet line ${i + 1} with enough words to occupy vertical space`).join('\n')
  const tallLines = Array.from({ length: 34 }, (_, i) => `Tall slide line ${i + 1}\\`).join('\n')

  await writeFile(join(dir, 'deck.qmd'), `---
title: Aside Flow Test
format:
  revealjs:
    width: 1280
    height: 720
    center: false
---

## Short Slide With Aside And Centered Figure

<img src="fig.svg" class="r-stretch quarto-figure-center">

::: aside
Short slide aside pinned to the bottom of the 720px slide.
:::

## Near-Full Slide With Aside

${nearFullLines}

::: aside
Source: American Community Survey 5-year estimates (near-full slide aside).
:::

## Tall Slide With Aside And Footnote

${tallLines}
Final paragraph with an inline footnote^[Inline footnote rendered into aside-footnotes.] at the bottom.

::: aside
Additional aside block on a tall overflowing slide.
:::

## Tall Slide With No Aside

${tallLines}
Final paragraph without any aside.

## Tall Slide With Empty Aside

${tallLines}
Final paragraph without any aside.

## Slide With Aside And Speaker Notes

Body paragraph before the aside and speaker notes.

::: aside
Visible slide aside below body paragraph.
:::

::: {.notes}
Speaker note text only visible when notes are toggled on.
:::
`)

  await run('quarto', ['render', 'deck.qmd'], { cwd: dir })
  const raw = (await readFile(join(dir, 'deck.html'), 'utf8'))
    .replace(/<p>(<img\b[^>]*>)<\/p>/, '$1')
    .replace(
      /(<section id="tall-slide-with-empty-aside"[\s\S]*?)(<\/section>)/,
      '$1<aside></aside>$2',
    )
  await writeFile(join(dir, 'bare.html'), raw)
  await writeFile(join(dir, 'deck.html'), injectSlidesBridge(raw))
  await writeFile(join(dir, 'pub.html'), injectSlidesBridge(raw, { publication: true }))
  const layoutJs = await deckLayoutSource()

  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/host') {
      res.setHeader('content-type', 'text/html')
      res.end(HOST(url.searchParams.get('f') || 'deck.html', layoutJs))
      return
    }
    const rel = url.pathname.replace(/^\/deck\//, '')
    try {
      const body = await readFile(join(dir, rel))
      res.setHeader('content-type', MIME[extname(rel)] || 'application/octet-stream')
      res.end(body)
    } catch {
      res.statusCode = 404
      res.end()
    }
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const base = `http://127.0.0.1:${srv.address().port}`

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })

  const measureSlides = async frame => frame.evaluate(() => {
    const pages = document.querySelectorAll('.scroll-page')
    const sections = pages.length
      ? Array.from(pages, p => ({ holder: p, sec: p.querySelector('section.slide, section') }))
      : Array.from(document.querySelectorAll('.slides > section'), sec => ({ holder: sec, sec }))
    return sections.map(({ holder, sec }, idx) => {
      const holderRect = holder.getBoundingClientRect()
      const secRect = sec.getBoundingClientRect()
      const aside = sec.querySelector('aside:not(.notes), div.aside')
      const notes = sec.querySelector('aside.notes')
      const img = sec.querySelector(':scope > img')
      const bodyChildren = Array.from(sec.children).filter(
        el => !el.matches('aside, div.aside') && getComputedStyle(el).display !== 'none',
      )
      const lastBody = bodyChildren[bodyChildren.length - 1] || null
      const lastBodyRect = lastBody ? lastBody.getBoundingClientRect() : null
      const asideRect = aside ? aside.getBoundingClientRect() : null
      const asideStyle = aside ? getComputedStyle(aside) : null
      const notesStyle = notes ? getComputedStyle(notes) : null
      const notesRect = notes ? notes.getBoundingClientRect() : null
      const imgRect = img ? img.getBoundingClientRect() : null
      return {
        idx,
        secDisplay: getComputedStyle(sec).display,
        secLeft: secRect.left,
        secRight: secRect.right,
        secWidth: secRect.width,
        holderTop: holderRect.top,
        holderHeight: holderRect.height,
        holderBottom: holderRect.bottom,
        lastBodyBottom: lastBodyRect ? lastBodyRect.bottom : null,
        asidePosition: asideStyle ? asideStyle.position : null,
        asideDisplay: asideStyle ? asideStyle.display : null,
        asideTop: asideRect ? asideRect.top : null,
        asideBottom: asideRect ? asideRect.bottom : null,
        asideHeight: asideRect ? asideRect.height : null,
        overlapPx:
          asideRect && lastBodyRect ? Math.max(0, lastBodyRect.bottom - asideRect.top) : 0,
        pastHolderPx:
          asideRect ? Math.max(0, asideRect.bottom - holderRect.bottom) : 0,
        notesDisplay: notesStyle ? notesStyle.display : null,
        notesTop: notesRect ? notesRect.top : null,
        notesHeight: notesRect ? notesRect.height : null,
        imgWidth: imgRect ? imgRect.width : null,
        imgLeft: imgRect ? imgRect.left : null,
        imgRight: imgRect ? imgRect.right : null,
      }
    })
  })

  // Slide indices in rendered deck:
  // 0: Title slide
  // 1: Short Slide With Aside And Centered Figure
  // 2: Near-Full Slide With Aside
  // 3: Tall Slide With Aside And Footnote
  // 4: Tall Slide With No Aside
  // 5: Tall Slide With Empty Aside
  // 6: Slide With Aside And Speaker Notes

  // 1. Counterfactual on bare Quarto output: without SLIDE_ASIDE_FLOW_STYLE,
  // Quarto's `position: absolute; bottom: 20px` leaves aside out of flow and
  // overlapping body content on the near-full and tall slides.
  await page.goto(`${base}/deck/bare.html?view=scroll`)
  await page.waitForFunction(() => window.Reveal?.isReady?.())
  const bareSlides = await measureSlides(page)
  assert.equal(bareSlides[2].asidePosition, 'absolute', 'counterfactual: bare Quarto slide aside is position:absolute')
  assert.ok(
    bareSlides[2].overlapPx > 0 || bareSlides[3].overlapPx > 0,
    `counterfactual: bare Quarto aside overlaps preceding body content (near-full overlap=${bareSlides[2].overlapPx}px, tall overlap=${bareSlides[3].overlapPx}px)`,
  )

  // 2. Canvas strip (`_tldaDeck=1` inside HOST, laid out by shipped deckLayout):
  await page.goto(`${base}/host?f=deck.html`)
  await page.waitForFunction(
    () => document.querySelector('#f')?.contentDocument?.querySelector('.scroll-page')?.style.height,
  )
  const extent = await page.evaluate(() => window.__lastExtent)
  assert.ok(extent && Array.isArray(extent.slides), 'host received tlda-deck-extent')

  const stripFrame = page.frames()[1]
  const stripSlides = await measureSlides(stripFrame)

  // Short slide (slide 1): aside is pinned to the bottom of the 720px slide box
  // (not floating 1em below the figure in the upper half), and the direct
  // `<img class="quarto-figure-center">` keeps its intrinsic 400px width and
  // horizontal centering.
  const shortSlide = stripSlides[1]
  assert.equal(shortSlide.holderHeight, 720, 'short slide keeps 720px authored height')
  assert.ok(
    shortSlide.asideTop > shortSlide.lastBodyBottom + 150,
    `short slide aside is pushed down by margin-top:auto (asideTop=${shortSlide.asideTop}, lastBodyBottom=${shortSlide.lastBodyBottom})`,
  )
  assert.ok(
    shortSlide.holderBottom - shortSlide.asideBottom <= 40,
    `short slide aside sits at the bottom of the 720px slide (holderBottom=${shortSlide.holderBottom}, asideBottom=${shortSlide.asideBottom})`,
  )
  assert.ok(
    Math.abs(shortSlide.imgWidth - 400) <= 2,
    `direct <img> child keeps its 400px intrinsic width instead of stretching to ${shortSlide.secWidth}px (got ${shortSlide.imgWidth}px)`,
  )
  assert.ok(
    Math.abs((shortSlide.imgLeft + shortSlide.imgRight) / 2 - (shortSlide.secLeft + shortSlide.secRight) / 2) <= 2,
    'direct <img class="quarto-figure-center"> stays horizontally centered inside flex section',
  )

  // All slides with visible asides (1, 2, 3, 6): relative, below body, inside holder.
  for (const i of [1, 2, 3, 6]) {
    const s = stripSlides[i]
    assert.equal(s.asidePosition, 'relative', `strip slide ${i}: aside is position:relative`)
    assert.ok(s.asideHeight > 10, `strip slide ${i}: aside has positive height (${s.asideHeight})`)
    assert.ok(
      s.asideTop >= s.lastBodyBottom - 0.5,
      `strip slide ${i}: aside top (${s.asideTop}) sits at or below last body bottom (${s.lastBodyBottom})`,
    )
    assert.ok(
      s.pastHolderPx <= 1,
      `strip slide ${i}: aside bottom (${s.asideBottom}) is inside grown scroll-page holder (${s.holderBottom})`,
    )
  }

  // Extent contentHeight grows to include the non-empty aside (slide 3 vs slide 4),
  // while an empty <aside></aside> adds 0px (slide 5 vs slide 4).
  const tallWithAsideH = extent.slides[3].contentHeight
  const tallNoAsideH = extent.slides[4].contentHeight
  const tallEmptyAsideH = extent.slides[5].contentHeight
  assert.ok(
    tallWithAsideH > tallNoAsideH + 20,
    `tlda-deck-extent contentHeight includes aside (${tallWithAsideH} > ${tallNoAsideH})`,
  )
  assert.equal(
    tallEmptyAsideH,
    tallNoAsideH,
    `empty <aside></aside> adds 0px to contentHeight (${tallEmptyAsideH} === ${tallNoAsideH})`,
  )
  assert.equal(stripSlides[5].asideDisplay, 'none', 'empty <aside></aside> is display:none')

  // Idempotence across repeated layout/measurement passes (no height ratcheting):
  // Trigger a DOM attribute mutation under .slides and wait 350ms for
  // maybeRepostDeckExtent(); verify heights do not ratchet upward.
  const heightsBefore = extent.slides.map(s => s.contentHeight)
  await stripFrame.evaluate(() => {
    document.querySelector('.slides')?.setAttribute('data-recheck', '1')
  })
  await page.waitForTimeout(350)
  const extentAfter = await page.evaluate(() => window.__lastExtent)
  assert.deepEqual(
    extentAfter.slides.map(s => s.contentHeight),
    heightsBefore,
    'deckContentHeights is idempotent after applyDeckLayout (no height ratcheting)',
  )

  // Speaker notes (`aside.notes`) stay hidden by default and expand in flow
  // BELOW the regular aside when toggled on.
  assert.equal(stripSlides[6].notesDisplay, 'none', 'speaker notes hidden by default')
  assert.equal(stripSlides[6].notesHeight, 0, 'hidden speaker notes take 0px height')

  await stripFrame.evaluate(() => {
    window.postMessage({ type: 'tlda-speaker-notes', show: true }, '*')
  })
  await stripFrame.waitForFunction(
    () => document.documentElement.getAttribute('data-tlda-notes') === 'show',
  )
  const stripSlidesWithNotes = await measureSlides(stripFrame)
  assert.equal(stripSlidesWithNotes[6].notesDisplay, 'block', 'speaker notes display:block when shown')
  assert.ok(stripSlidesWithNotes[6].notesHeight > 10, 'speaker notes have positive height when shown')
  assert.equal(stripSlidesWithNotes[6].asidePosition, 'relative', 'regular slide aside stays in flow when notes shown')
  assert.ok(
    stripSlidesWithNotes[6].notesTop >= stripSlidesWithNotes[6].asideBottom - 0.5,
    `speaker notes (order:100, top=${stripSlidesWithNotes[6].notesTop}) render below slide aside (order:99, bottom=${stripSlidesWithNotes[6].asideBottom})`,
  )

  // 3. Standalone / published deck view (`/deck/pub.html`, non-scroll paged Reveal
  // with both SLIDES_STANDALONE_LAYOUT_STYLE and SLIDE_ASIDE_FLOW_STYLE active):
  await page.goto(`${base}/deck/pub.html`)
  await page.waitForFunction(() => window.Reveal?.isReady?.())

  // On slide 0, non-present slides (1..6) must NOT become display:flex or visible!
  // (Reveal sets inline display:block + hidden="" on nearby future slides within
  // viewDistance, and display:none beyond viewDistance.)
  const initialDisplays = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.slides > section'), s => ({
      present: s.classList.contains('present'),
      hidden: s.hidden,
      display: getComputedStyle(s).display,
      visibility: getComputedStyle(s).visibility,
    })),
  )
  assert.equal(initialDisplays[0].present, true)
  assert.equal(initialDisplays[0].display, 'flex')
  assert.equal(initialDisplays[0].hidden, false)
  for (let i = 1; i < initialDisplays.length; i++) {
    assert.equal(initialDisplays[i].present, false)
    assert.notEqual(initialDisplays[i].display, 'flex', `non-present slide ${i} is not turned into display:flex`)
    assert.ok(
      initialDisplays[i].display === 'none' || initialDisplays[i].hidden === true || initialDisplays[i].visibility === 'hidden',
      `non-present slide ${i} remains hidden in non-scroll Reveal`,
    )
  }

  for (const i of [1, 2, 3, 6]) {
    const s = await page.evaluate(async idx => {
      const sections = document.querySelectorAll('.slides > section')
      const sec = sections[idx]
      const at = window.Reveal.getIndices(sec)
      window.Reveal.slide(at.h, at.v)
      await new Promise(resolve => setTimeout(resolve, 300))
      for (const el of [document.scrollingElement, document.documentElement, document.body, sec]) {
        if (el) el.scrollTop = el.scrollHeight
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const secRect = sec.getBoundingClientRect()
      const aside = sec.querySelector('aside:not(.notes), div.aside')
      const bodyChildren = Array.from(sec.children).filter(
        el => !el.matches('aside, div.aside') && getComputedStyle(el).display !== 'none',
      )
      const lastBody = bodyChildren[bodyChildren.length - 1]
      const lastBodyRect = lastBody.getBoundingClientRect()
      const asideRect = aside.getBoundingClientRect()
      const asideStyle = getComputedStyle(aside)
      return {
        secBottom: secRect.bottom,
        asidePosition: asideStyle.position,
        asideTop: asideRect.top,
        asideBottom: asideRect.bottom,
        lastBodyBottom: lastBodyRect.bottom,
        pastViewportPx: Math.max(0, Math.round(asideRect.bottom - window.innerHeight)),
      }
    }, i)
    assert.equal(s.asidePosition, 'relative', `standalone slide ${i}: aside is position:relative`)
    assert.ok(
      s.asideTop >= s.lastBodyBottom - 0.5,
      `standalone slide ${i}: aside top (${s.asideTop}) >= last body bottom (${s.lastBodyBottom})`,
    )
    assert.equal(
      s.pastViewportPx,
      0,
      `standalone slide ${i}: aside is reachable by scrolling (pastViewportPx=${s.pastViewportPx})`,
    )
    if (i === 1) {
      assert.ok(
        s.asideTop > s.lastBodyBottom + 100,
        `standalone short slide: aside is pushed to bottom of slide (asideTop=${s.asideTop}, lastBodyBottom=${s.lastBodyBottom})`,
      )
      assert.ok(
        s.secBottom - s.asideBottom <= 40,
        `standalone short slide: aside sits at bottom of section (secBottom=${s.secBottom}, asideBottom=${s.asideBottom})`,
      )
    }
  }
})
