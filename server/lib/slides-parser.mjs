/**
 * Parse a reveal.js HTML file to extract slide metadata.
 *
 * Quarto revealjs output structure:
 *   <div class="reveal"><div class="slides">
 *     <section id="title-slide" class="quarto-title-block ...">  ← title slide
 *     <section>                                                   ← level1 wrapper
 *       <section class="title-slide slide level1 ...">           ← section title
 *       <section class="slide level2 ...">                       ← actual slide
 *       <section class="slide level2 ...">
 *     </section>
 *     ...
 *
 * Each <section> with "slide" in class or "quarto-title-block" is a slide.
 * Nested sections = vertical slide groups; we flatten them.
 */

const SLIDES_CONTAINER = /<div\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bslides\b)[^>]*>/i

/**
 * Whether the HTML holds a reveal slides container: the parser's own
 * precondition, shared so callers can skip non-deck HTML without tripping the
 * warn below. Quarto/reveal output may add extra classes or attributes, so
 * this matches the class token instead of one exact tag. No /g flag, so
 * `test` and `exec` hold no match state between calls.
 */
export function hasSlidesContainer(html) {
  return SLIDES_CONTAINER.test(html)
}

/** Deck dimensions from Reveal.initialize({ width: N, height: N }), or reveal's defaults. */
function readDeckDimensions(html) {
  let width = 960
  let height = 700
  const initBlock = html.match(/Reveal\.initialize\(\{[\s\S]*?\}\s*\)/)
  if (initBlock) {
    const wMatch = initBlock[0].match(/width:\s*(\d+)/)
    const hMatch = initBlock[0].match(/height:\s*(\d+)/)
    if (wMatch) width = parseInt(wMatch[1], 10)
    if (hMatch) height = parseInt(hMatch[1], 10)
  }
  return { width, height }
}

/**
 * @param {string} html - Full reveal.js HTML content
 * @returns {{ slides: Array<{index: number, title: string, id: string}>, width: number, height: number }}
 */
export function parseRevealSlides(html) {
  const slides = []

  const { width, height } = readDeckDimensions(html)

  // Find the reveal slides container, by the shared pattern above.
  const slidesMatch = SLIDES_CONTAINER.exec(html)
  if (!slidesMatch) {
    console.warn('[slides-parser] No <div class="slides"> found')
    return { slides, width, height }
  }

  // Extract top-level <section> elements from the slides container.
  // We can't use a real DOM parser in Node easily, so use a simple
  // state machine that tracks section nesting depth.
  const content = html.slice(slidesMatch.index + slidesMatch[0].length)
  let slideIndex = 0

  // Match all <section ...> tags and their nesting
  const sectionRegex = /<section([^>]*)>|<\/section>/g
  let match
  let depth = 0  // depth within .slides div
  let currentAttrs = null

  // Collect all section open/close events with their positions
  const events = []
  while ((match = sectionRegex.exec(content)) !== null) {
    if (match[0] === '</section>') {
      events.push({ type: 'close', pos: match.index })
    } else {
      events.push({ type: 'open', attrs: match[1], pos: match.index })
    }
  }

  // Walk events to find slides, tracking (indexh, indexv) coordinates.
  // Depth 1 = direct child of .slides div
  //   - with "slide" class = standalone horizontal slide (indexh++, indexv=0)
  //   - without "slide" class = horizontal section wrapper (indexh++)
  // Depth 2 = inside a wrapper = vertical sub-slide (indexv++)
  depth = 0
  let indexh = -1
  let indexv = 0
  let inWrapper = false  // depth-1 section that is NOT itself a slide

  for (const event of events) {
    if (event.type === 'open') {
      depth++
      const attrs = event.attrs || ''
      const classMatch = attrs.match(/\bclass\s*=\s*["']([^"']*)["']/i)
      const idMatch = attrs.match(/\bid\s*=\s*["']([^"']*)["']/i)
      const cls = classMatch ? classMatch[1] : ''
      const id = idMatch ? idMatch[1] : ''
      // Quarto's end-of-document footnotes page carries no `slide` class
      // ("footnotes footnotes-end-of-document smaller scrollable"), so the walk below
      // read it as a horizontal WRAPPER and emitted no entry: reveal's scroll view gave
      // the page a box at runtime, the address space did not, and the navigator's total
      // came up one short with Next stopping on the slide before it. Named for the same
      // reason quarto-title-block is -- Quarto generates it and does not class it as a
      // slide. Exact class token rather than a substring, so `no-footnotes` cannot match.
      const isSlide = cls.includes('slide') || cls.includes('quarto-title-block') ||
        cls.split(/\s+/).includes('footnotes')

      if (depth === 1) {
        if (isSlide) {
          // Standalone horizontal slide
          indexh++
          indexv = 0
          inWrapper = false
          const afterSection = content.slice(event.pos, event.pos + 2000)
          // Skip Quarto hidden macro-definition slides (content is only <div class="hidden">)
          const afterTag = afterSection.replace(/^<section[^>]*>\s*/, '')
          if (/^<div class="hidden">/.test(afterTag)) continue
          let title = ''
          const h1Match = afterSection.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/)
          if (h1Match) title = h1Match[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
          slides.push({ index: slideIndex++, indexh, indexv, title: title || `Slide ${slideIndex}`, id })
        } else {
          // Wrapper section — starts a new horizontal group
          indexh++
          indexv = 0
          inWrapper = true
        }
      } else if (depth === 2 && inWrapper && isSlide) {
        // Vertical sub-slide within a wrapper
        const afterSection = content.slice(event.pos, event.pos + 2000)
        let title = ''
        const h1Match = afterSection.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/)
        if (h1Match) title = h1Match[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
        slides.push({ index: slideIndex++, indexh, indexv, title: title || `Slide ${slideIndex}`, id })
        indexv++
      }
    } else {
      if (depth === 1) inWrapper = false
      depth--
      if (depth < 0) break
    }
  }

  return { slides, width, height }
}

/**
 * The page-info entry for a deck: ONE document, carrying its address space.
 *
 * A deck used to be cut into one document per slide so it would fit canvas
 * coordinates. That is what broke it: quarto-live gives one webR session per
 * DOCUMENT, so 31 documents were 31 sessions, and a name defined on one slide
 * was invisible to every other. Measured on a 31-slide deck: 23 of the 24
 * cell-bearing documents had no setup block, and 20 referenced a name defined
 * on an earlier slide.
 *
 * So the deck stays whole and the window manager adapts to it instead. The
 * entry carries the extent — one `{indexh, indexv}` per slide — which is what
 * the client lays out and what the TOC lists.
 *
 * `slides` here agrees exactly with what reveal reports at runtime from
 * `getIndices(el)`: checked on a 31-slide deck, both give maxH 3, maxV 20 and
 * 4 distinct columns. Reveal's own `getHorizontalSlides()`/`getVerticalSlides()`
 * accessors do NOT agree with either (they answered 2 and 0 on that deck), so
 * they are not a source of extent anywhere.
 *
 * @param {string} html - Full reveal.js HTML
 * @param {string} filename - HTML filename (e.g. "swissrollera.html")
 */
export function deckPageInfo(html, filename) {
  const { slides, width, height } = parseRevealSlides(html)
  return {
    file: filename,
    width,
    height,
    title: slides[0]?.title || filename.replace(/\.html$/i, ''),
    slides: slides.map(s => ({
      index: s.index,
      indexh: s.indexh,
      indexv: s.indexv,
      title: s.title,
      id: s.id,
    })),
  }
}
