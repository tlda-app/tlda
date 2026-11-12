// Quarto compiles `::: aside` blocks and inline `^[...]` footnotes in RevealJS
// decks to `<aside>` (or `<div class="aside">`) inside `.reveal .slides section`
// and styles `.reveal .slide aside, .reveal .slide div.aside` with
// `position: absolute; bottom: 20px`. Under tlda's unbounded-height slide
// contract, out-of-flow absolute asides collide with body text/figures near or
// past the authored slide height and are invisible to `sec.scrollHeight` in
// `deckContentHeights()` before growth.
//
// `SLIDE_ASIDE_FLOW_STYLE` (`<style id="tlda-slide-aside-flow">`) restores
// normal block flow for `.reveal .slides section aside:not(.notes)` and
// `.reveal .slides section div.aside` across the canvas strip (`_tldaDeck=1`),
// Classroom, and standalone/published decks while leaving speaker notes
// (`aside.notes`), `.reveal > aside.controls`, and chapter margin asides alone.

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
addEventListener('message', e => {
  if (!e.data || e.data.type !== 'tlda-deck-extent') return
  window.__lastExtent = e.data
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
    /\.reveal \.slides section aside:not\(\.notes\),\.reveal \.slides section div\.aside\{position:relative!important;bottom:auto!important;top:auto!important;margin-top:1em\}/,
  )
  assert.match(
    bridged,
    /\.reveal \.slides section aside:not\(\.notes\):empty,\.reveal \.slides section div\.aside:empty\{display:none;margin-top:0\}/,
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

test('Reveal slide asides and footnotes flow below body content without overlap or clipping on the canvas strip and standalone view', async t => {
  const { chromium } = await import('playwright')
  const dir = await mkdtemp(join(tmpdir(), 'tlda-deck-aside-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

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
  const raw = (await readFile(join(dir, 'deck.html'), 'utf8')).replace(
    /(<section id="tall-slide-with-empty-aside"[\s\S]*?)(<\/section>)/,
    '$1<aside></aside>$2',
  )
  await writeFile(join(dir, 'bare.html'), raw)
  await writeFile(join(dir, 'deck.html'), injectSlidesBridge(raw))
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

  // Measure every slide's last non-aside body element vs. its visible aside,
  // plus any overflow past the slide holder.
  const measureSlides = async frame => frame.evaluate(() => {
    const pages = document.querySelectorAll('.scroll-page')
    const sections = pages.length
      ? Array.from(pages, p => ({ holder: p, sec: p.querySelector('section.slide, section') }))
      : Array.from(document.querySelectorAll('.slides > section'), sec => ({ holder: sec, sec }))
    return sections.map(({ holder, sec }, idx) => {
      const holderRect = holder.getBoundingClientRect()
      const aside = sec.querySelector('aside:not(.notes), div.aside')
      const notes = sec.querySelector('aside.notes')
      // Find the last visible non-aside element inside the section.
      const bodyChildren = Array.from(sec.children).filter(
        el => !el.matches('aside, div.aside') && getComputedStyle(el).display !== 'none',
      )
      const lastBody = bodyChildren[bodyChildren.length - 1] || null
      const lastBodyRect = lastBody ? lastBody.getBoundingClientRect() : null
      const asideRect = aside ? aside.getBoundingClientRect() : null
      const asideStyle = aside ? getComputedStyle(aside) : null
      const notesStyle = notes ? getComputedStyle(notes) : null
      const notesRect = notes ? notes.getBoundingClientRect() : null
      return {
        idx,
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
        notesHeight: notesRect ? notesRect.height : null,
      }
    })
  })

  // 1. Counterfactual on bare Quarto output: without SLIDE_ASIDE_FLOW_STYLE,
  // Quarto's `position: absolute; bottom: 20px` leaves aside out of flow and
  // overlapping body content on the near-full and tall slides.
  await page.goto(`${base}/deck/bare.html?view=scroll`)
  await page.waitForFunction(() => window.Reveal?.isReady?.())
  const bareSlides = await measureSlides(page)
  assert.equal(bareSlides[1].asidePosition, 'absolute', 'counterfactual: bare Quarto slide aside is position:absolute')
  assert.ok(
    bareSlides[1].overlapPx > 0 || bareSlides[2].overlapPx > 0,
    `counterfactual: bare Quarto aside overlaps preceding body content (near-full overlap=${bareSlides[1].overlapPx}px, tall overlap=${bareSlides[2].overlapPx}px)`,
  )

  // 2. Canvas strip (`_tldaDeck=1` inside HOST, laid out by shipped deckLayout):
  await page.goto(`${base}/host?f=deck.html`)
  await page.waitForFunction(
    () => document.querySelector('#f')?.contentDocument?.querySelector('.scroll-page')?.style.height,
  )
  const extent = await page.evaluate(() => window.__lastExtent)
  assert.ok(extent && Array.isArray(extent.slides), 'host received tlda-deck-extent')

  // Slide indices in rendered deck:
  // 0: Title slide
  // 1: Near-Full Slide With Aside
  // 2: Tall Slide With Aside And Footnote
  // 3: Tall Slide With No Aside
  // 4: Tall Slide With Empty Aside
  // 5: Slide With Aside And Speaker Notes
  const stripFrame = page.frames()[1]
  const stripSlides = await measureSlides(stripFrame)

  for (const i of [1, 2, 5]) {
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

  // Extent contentHeight grows to include the non-empty aside (slide 2 vs slide 3),
  // while an empty <aside></aside> adds 0px (slide 4 vs slide 3).
  const tallWithAsideH = extent.slides[2].contentHeight
  const tallNoAsideH = extent.slides[3].contentHeight
  const tallEmptyAsideH = extent.slides[4].contentHeight
  assert.ok(
    tallWithAsideH > tallNoAsideH + 20,
    `tlda-deck-extent contentHeight includes aside (${tallWithAsideH} > ${tallNoAsideH})`,
  )
  assert.equal(
    tallEmptyAsideH,
    tallNoAsideH,
    `empty <aside></aside> adds 0px to contentHeight (${tallEmptyAsideH} === ${tallNoAsideH})`,
  )
  assert.equal(stripSlides[4].asideDisplay, 'none', 'empty <aside></aside> is display:none')

  // Speaker notes (`aside.notes`) stay hidden by default and expand in flow when toggled on.
  assert.equal(stripSlides[5].notesDisplay, 'none', 'speaker notes hidden by default')
  assert.equal(stripSlides[5].notesHeight, 0, 'hidden speaker notes take 0px height')

  await stripFrame.evaluate(() => {
    window.postMessage({ type: 'tlda-speaker-notes', show: true }, '*')
  })
  await stripFrame.waitForFunction(
    () => document.documentElement.getAttribute('data-tlda-notes') === 'show',
  )
  const stripSlidesWithNotes = await measureSlides(stripFrame)
  assert.equal(stripSlidesWithNotes[5].notesDisplay, 'block', 'speaker notes display:block when shown')
  assert.ok(stripSlidesWithNotes[5].notesHeight > 10, 'speaker notes have positive height when shown')
  assert.equal(stripSlidesWithNotes[5].asidePosition, 'relative', 'regular slide aside stays in flow when notes shown')

  // 3. Standalone / published deck view (`/deck/deck.html?view=scroll`):
  // In standalone scroll view (and paged view when scrolled to the bottom of
  // each slide), SLIDES_STANDALONE_LAYOUT_STYLE + SLIDE_ASIDE_FLOW_STYLE keep
  // every aside in flow below body content and reachable inside the viewport.
  await page.goto(`${base}/deck/deck.html`)
  await page.waitForFunction(() => window.Reveal?.isReady?.())
  for (const i of [1, 2, 5]) {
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
      const aside = sec.querySelector('aside:not(.notes), div.aside')
      const bodyChildren = Array.from(sec.children).filter(
        el => !el.matches('aside, div.aside') && getComputedStyle(el).display !== 'none',
      )
      const lastBody = bodyChildren[bodyChildren.length - 1]
      const lastBodyRect = lastBody.getBoundingClientRect()
      const asideRect = aside.getBoundingClientRect()
      const asideStyle = getComputedStyle(aside)
      return {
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
  }
})
