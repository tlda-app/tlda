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

import { decodeHtmlEntities } from './html-toc-extractor.mjs'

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

/**
 * Fragment steps within one slide's HTML, by the same rule the deck bridge
 * reports at runtime (`tlda-fragment-state`): distinct `data-fragment-index`
 * values, plus one step per `.fragment` without an index. Two static
 * adjustments keep the count equal to what the walk will report:
 * - KaTeX `\class{fragment=N}` elements carry a numeric index but gain the
 *   `.fragment` class only at render (the KaTeX shim adds it), so a numeric
 *   index alone joins the set; a non-numeric index without the class does
 *   not (the shim's /^\d+$/ gate refuses it, measured in the format).
 * - An empty/non-numeric index WITH the class keys by its raw value,
 *   exactly as the bridge's Set does.
 * Grouping matches, so grouped fragments (shared index) count once here
 * and once in the walk. Auto keys are positional within this scan; only
 * the group COUNT crosses to callers (states = steps + 1).
 */
export function countFragmentSteps(sectionHtml) {
  // Comments are not elements: a commented-out fragment must not count, the
  // way the bridge's querySelectorAll never sees it.
  const scanned = String(sectionHtml || '').replace(/<!--[\s\S]*?-->/g, '')
  const groups = new Set()
  const TAG_RE = /<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
  let tag
  let auto = 0
  while ((tag = TAG_RE.exec(scanned)) !== null) {
    const attrs = tag[2] || ''
    const cls = attrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
    const classes = cls ? (cls[1] !== undefined ? cls[1] : cls[2]) : ''
    const hasFragmentClass = classes.split(/\s+/).includes('fragment')
    const idx = attrs.match(/\bdata-fragment-index\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
    const idxVal = idx ? (idx[1] !== undefined ? idx[1] : idx[2]) : null
    const numericIndex = idxVal !== null && /^\d+$/.test(idxVal)
    if (!hasFragmentClass && !numericIndex) continue
    if (idxVal !== null && (hasFragmentClass || numericIndex)) groups.add(`i:${idxVal}`)
    else groups.add(`a:${auto++}`)
  }
  return groups.size
}

/**
 * First `data-source-line` stamp in document order within one slide's HTML,
 * plus whether the stamped element is a heading. The stamp identifies the
 * slide's topmost stamped block — its exact heading line only when the
 * heading itself carries the stamp (a stamped paragraph above an unstamped
 * heading is not the heading's line). Null when the render carries no
 * stamps. Slide-level only: nothing here maps individual fragments.
 */
export function firstSourceStamp(sectionHtml) {
  const scanned = String(sectionHtml || '').replace(/<!--[\s\S]*?-->/g, '')
  const TAG_RE = /<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
  let tag
  while ((tag = TAG_RE.exec(scanned)) !== null) {
    const m = (tag[2] || '').match(/\bdata-source-line\s*=\s*(?:"(\d+)"|'(\d+)')/i)
    if (m) return { line: Number(m[1] !== undefined ? m[1] : m[2]), isHeading: /^h[1-6]$/i.test(tag[1]) }
  }
  return null
}

export function firstSourceLine(sectionHtml) {
  return firstSourceStamp(sectionHtml)?.line ?? null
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
 * Whether a slide section's inner HTML is nothing but `::: {.hidden}` divs.
 * Quarto gives a hidden block written before the deck's first heading a slide
 * section of its own, and reveal shows that section as an empty page.
 * Divs are matched with their nesting, so a hidden div that contains divs is
 * removed whole.
 */
const HIDDEN_DIV_OPEN = /<div\b(?=[^>]*\bclass\s*=\s*["'](?:[^"']*\s)?hidden(?:\s[^"']*)?["'])[^>]*>/i

function stripHiddenDivs(inner) {
  let rest = inner
  let found = 0
  for (;;) {
    const open = HIDDEN_DIV_OPEN.exec(rest)
    if (!open) return { found, rest }
    const tags = /<div\b[^>]*>|<\/div>/gi
    tags.lastIndex = open.index + open[0].length
    let depth = 1
    let end = -1
    let tag
    while ((tag = tags.exec(rest)) !== null) {
      depth += tag[0][1] === '/' ? -1 : 1
      if (depth === 0) { end = tag.index + tag[0].length; break }
    }
    if (end < 0) return { found, rest }
    rest = rest.slice(0, open.index) + rest.slice(end)
    found++
  }
}

export function isHiddenOnlySlide(inner) {
  const { found, rest } = stripHiddenDivs(inner)
  return found > 0 && rest.trim() === ''
}

/**
 * One slide entry: address + title + identity, plus the fragment frame model
 * and the slide's source stamp. `fragmentSteps` counts distinct fragment
 * groups (shared data-fragment-index counts once); `frames` is steps + 1
 * (the unfragmented base state), matching what the linearizer walk reports
 * per slide at runtime. `sourceLine` is the slide's topmost stamped block or
 * null when the render carries no stamps; `sourceLineIsHeading` says whether
 * that stamp sits on the heading (null when unstamped). `sourceKind` identifies
 * generated title blocks from their class, never from a guessed slide ID.
 */
function slideEntry(index, indexh, indexv, title, id, inner, cls) {
  const fragmentSteps = countFragmentSteps(inner)
  const stamp = firstSourceStamp(inner)
  return {
    index, indexh, indexv,
    title: title || `Slide ${index + 1}`,
    id,
    fragmentSteps,
    frames: fragmentSteps + 1,
    sourceLine: stamp?.line ?? null,
    sourceLineIsHeading: stamp ? stamp.isHeading : null,
    ...(cls.split(/\s+/).includes('quarto-title-block') ? { sourceKind: 'title-metadata' } : {}),
  }
}

/**
 * Hide the empty page a hidden-only slide makes, in the deck as served.
 *
 * Its hidden content is kept, moved to the start of the next slide: a hidden
 * block holds setup the rest of the deck needs (KaTeX \gdef macros, R and webR
 * includes), and reveal deletes a data-visibility="hidden" section from the
 * DOM at init. The moved block loses its source-line stamps, so the slide it
 * joins keeps its own heading as its source location. The emptied section is
 * marked data-visibility="hidden", which reveal drops in every view and which
 * parseRevealSlides already skips, so the navigator, the deck and the reader
 * agree on the page list. A hidden-only slide with no slide after it keeps its
 * content and is only marked.
 */
export function foldHiddenOnlySlides(html) {
  const container = SLIDES_CONTAINER.exec(html)
  if (!container) return html
  const base = container.index + container[0].length
  const content = html.slice(base)
  const events = []
  const sectionRegex = /<section([^>]*)>|<\/section>/g
  let match
  while ((match = sectionRegex.exec(content)) !== null) {
    if (match[0] === '</section>') events.push({ type: 'close', pos: match.index })
    else events.push({ type: 'open', attrs: match[1], pos: match.index, tagEnd: match.index + match[0].length })
  }
  const isSlideAttrs = attrs => /\bclass\s*=\s*["'][^"']*\bslide\b/i.test(attrs || '')
  const closeOf = i => {
    let depth = 0
    for (let j = i; j < events.length; j++) {
      depth += events[j].type === 'open' ? 1 : -1
      if (depth === 0) return j
    }
    return -1
  }
  const edits = []
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (event.type !== 'open' || !isSlideAttrs(event.attrs)) continue
    if (/\bdata-visibility\s*=/i.test(event.attrs)) continue
    const close = closeOf(i)
    if (close < 0) continue
    const inner = content.slice(event.tagEnd, events[close].pos)
    if (!isHiddenOnlySlide(inner)) continue
    const next = events.findIndex((e, j) => j > close && e.type === 'open' && isSlideAttrs(e.attrs))
    edits.push({ at: event.tagEnd - 1, text: ' data-visibility="hidden"' })
    if (next < 0) continue
    edits.push({ from: event.tagEnd, to: events[close].pos, text: '' })
    edits.push({ at: events[next].tagEnd, text: inner.replace(/\sdata-source-(?:end-)?line="[^"]*"/g, '') })
  }
  if (!edits.length) return html
  let out = content
  for (const edit of edits.sort((a, b) => (b.at ?? b.from) - (a.at ?? a.from))) {
    out = edit.at !== undefined
      ? out.slice(0, edit.at) + edit.text + out.slice(edit.at)
      : out.slice(0, edit.from) + edit.text + out.slice(edit.to)
  }
  return html.slice(0, base) + out
}

/**
 * @param {string} html - Full reveal.js HTML content
 * @returns {{ slides: Array<{index: number, indexh: number, indexv: number, title: string, id: string, fragmentSteps: number, frames: number, sourceLine: number|null, sourceLineIsHeading: boolean|null, sourceKind?: string}>, width: number, height: number }}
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
      events.push({ type: 'open', attrs: match[1], pos: match.index, tagEnd: match.index + match[0].length })
    }
  }

  // Inner HTML of the section opened at event index i (open tag excluded,
  // matching close excluded). Empty string when no matching close exists.
  const sectionInner = (i, openDepth) => {
    let dd = openDepth
    for (let j = i + 1; j < events.length; j++) {
      if (events[j].type === 'open') dd++
      else {
        dd--
        if (dd < openDepth) return content.slice(events[i].tagEnd, events[j].pos)
      }
    }
    return ''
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

  for (let ei = 0; ei < events.length; ei++) {
    const event = events[ei]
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
          // Skip only what reveal drops, and before it takes an address: a
          // `{visibility="hidden"}` slide is removed from the DOM at reveal
          // init, so it has no scroll page and later slides shift down. A
          // slide whose content is a `::: {.hidden}` div stays a page: reveal's
          // scroll view keeps every remaining section, so the manifest must
          // count it or every rect after it lands one page to the left of its
          // slide. Measured on nsw-identification-nov03: 31 entries against 32
          // pages, Advance stepping the fragments of the slide to the right of
          // the one on screen, and the 32-height extent never matching the
          // 31-rect layout, so tall slides were fitted at the authored height.
          if (/\bdata-visibility\s*=\s*["']hidden["']/i.test(attrs)) continue
          // A slide holding only hidden divs is not a page either. The served
          // deck folds its content into the next slide and marks it
          // data-visibility="hidden" (foldHiddenOnlySlides), so reveal drops it;
          // the build's own HTML still has it, so it is skipped here as well.
          if (isHiddenOnlySlide(sectionInner(ei, depth))) continue
          // Standalone horizontal slide
          indexh++
          indexv = 0
          inWrapper = false
          const afterSection = content.slice(event.pos, event.pos + 2000)
          let title = ''
          const h1Match = afterSection.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/)
          if (h1Match) title = decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
          slides.push(slideEntry(slideIndex++, indexh, indexv, title, id, sectionInner(ei, depth), cls))
        } else {
          // Wrapper section — starts a new horizontal group
          indexh++
          indexv = 0
          inWrapper = true
        }
      } else if (depth === 2 && inWrapper && isSlide) {
        // Vertical sub-slide within a wrapper; a hidden one has no page either.
        if (/\bdata-visibility\s*=\s*["']hidden["']/i.test(attrs)) continue
        if (isHiddenOnlySlide(sectionInner(ei, depth))) continue
        const afterSection = content.slice(event.pos, event.pos + 2000)
        let title = ''
        const h1Match = afterSection.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/)
        if (h1Match) title = decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
        slides.push(slideEntry(slideIndex++, indexh, indexv, title, id, sectionInner(ei, depth), cls))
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
      fragmentSteps: s.fragmentSteps,
      frames: s.frames,
      sourceLine: s.sourceLine,
      sourceLineIsHeading: s.sourceLineIsHeading,
      ...(s.sourceKind ? { sourceKind: s.sourceKind } : {}),
    })),
  }
}
