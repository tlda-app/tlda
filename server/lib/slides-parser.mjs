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
  const divs = []
  for (;;) {
    const open = HIDDEN_DIV_OPEN.exec(rest)
    if (!open) return { found, rest, divs }
    const tags = /<div\b[^>]*>|<\/div>/gi
    tags.lastIndex = open.index + open[0].length
    let depth = 1
    let end = -1
    let tag
    while ((tag = tags.exec(rest)) !== null) {
      depth += tag[0][1] === '/' ? -1 : 1
      if (depth === 0) { end = tag.index + tag[0].length; break }
    }
    if (end < 0) return { found, rest, divs }
    divs.push(rest.slice(open.index, end))
    rest = rest.slice(0, open.index) + rest.slice(end)
    found++
  }
}

export function isHiddenOnlySlide(inner) {
  const { found, rest } = stripHiddenDivs(inner)
  return found > 0 && rest.trim() === ''
}

function classTokens(attrs) {
  const m = (attrs || '').match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
  const raw = m ? (m[1] !== undefined ? m[1] : m[2]) : ''
  return raw ? raw.trim().split(/\s+/) : []
}

function hasClassToken(attrs, token) {
  return classTokens(attrs).includes(token)
}

function hasVisibilityHidden(attrs) {
  return /\bdata-visibility\s*=\s*["']hidden["']/i.test(attrs || '')
}

function isSlideSectionAttrs(attrs) {
  const m = (attrs || '').match(/\bclass\s*=\s*["']([^"']*)["']/i)
  const cls = m ? m[1] : ''
  return cls.includes('slide') || cls.includes('quarto-title-block') ||
    cls.split(/\s+/).includes('footnotes')
}

function parseSectionTree(content) {
  const roots = []
  const stack = []
  const sectionRegex = /<section([^>]*)>|<\/section>/g
  let match
  while ((match = sectionRegex.exec(content)) !== null) {
    if (match[0] === '</section>') {
      const node = stack.pop()
      if (!node) break
      node.closePos = match.index
      node.closeEnd = match.index + match[0].length
    } else {
      const node = {
        attrs: match[1] || '',
        pos: match.index,
        tagEnd: match.index + match[0].length,
        closePos: content.length,
        closeEnd: content.length,
        depth: stack.length + 1,
        children: [],
      }
      if (stack.length === 0) roots.push(node)
      else stack[stack.length - 1].children.push(node)
      stack.push(node)
    }
  }
  return roots
}

function addClassTokenToAttrs(attrs, token) {
  if (hasClassToken(attrs, token)) return attrs
  if (/\bclass\s*=\s*"([^"]*)"/i.test(attrs)) {
    return attrs.replace(/\bclass\s*=\s*"([^"]*)"/i, (_, c) => `class="${c ? `${c} ${token}` : token}"`)
  }
  if (/\bclass\s*=\s*'([^']*)'/i.test(attrs)) {
    return attrs.replace(/\bclass\s*=\s*'([^']*)'/i, (_, c) => `class='${c ? `${c} ${token}` : token}'`)
  }
  return `${attrs} class="${token}"`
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
function slideEntry(index, indexh, indexv, title, id, inner, cls, locked = false) {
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
    ...(locked ? { locked: true } : {}),
  }
}

/**
 * Hide non-page sections in the deck as served:
 * - hidden-only setup slides (`::: {.hidden}`), whose setup content moves to
 *   the start of the next visible slide so KaTeX \gdef macros and R/OJS setup
 *   still run when Reveal deletes `data-visibility="hidden"` sections at init;
 * - `.library` slides and every vertical sub-slide under a `# Section {.library}`
 *   level-1 title slide (`data-visibility="hidden"`, dropped and uncounted by Reveal);
 * - horizontal `<section>` wrappers that hold zero visible slides (e.g. an entire
 *   `.library` section, or an empty `<section></section>` wrapper), so Reveal does
 *   not render or count the empty wrapper as a blank slide;
 * - `.locked` on a level-1 section title slide propagates `locked` and
 *   `data-locked="true"` to its vertical child slides.
 */
export function foldHiddenOnlySlides(html, { includeLibrary = false } = {}) {
  const container = SLIDES_CONTAINER.exec(html)
  if (!container) return html
  const base = container.index + container[0].length
  const content = html.slice(base)
  const roots = parseSectionTree(content)
  if (!roots.length) return html

  const innerOf = node => content.slice(node.tagEnd, node.closePos)
  const slideNodes = []

  for (const top of roots) {
    if (isSlideSectionAttrs(top.attrs)) {
      const explicitHidden = hasVisibilityHidden(top.attrs)
      const isLib = hasClassToken(top.attrs, 'library')
      const hideLib = isLib && !includeLibrary
      const isLocked = hasClassToken(top.attrs, 'locked') || /\bdata-locked\s*=\s*["']true["']/i.test(top.attrs)
      const inner = (!explicitHidden && !hideLib && /\bclass\s*=\s*["'][^"']*\bslide\b/i.test(top.attrs))
        ? innerOf(top)
        : null
      const hiddenOnly = inner !== null && isHiddenOnlySlide(inner)
      top._slideMeta = { explicitHidden, isLib, hideLib, isLocked, hiddenOnly, inner, willHide: explicitHidden || hideLib || hiddenOnly }
      slideNodes.push(top)
    } else {
      const wrapperExplicitHidden = hasVisibilityHidden(top.attrs)
      const level1 = top.children.find(c => isSlideSectionAttrs(c.attrs) && hasClassToken(c.attrs, 'level1'))
      const wrapperLib = Boolean(level1 && hasClassToken(level1.attrs, 'library'))
      const wrapperLocked = Boolean(
        level1 && (hasClassToken(level1.attrs, 'locked') || /\bdata-locked\s*=\s*["']true["']/i.test(level1.attrs)),
      )
      for (const child of top.children) {
        if (!isSlideSectionAttrs(child.attrs)) continue
        const explicitHidden = wrapperExplicitHidden || hasVisibilityHidden(child.attrs)
        const isLib = wrapperLib || hasClassToken(child.attrs, 'library')
        const hideLib = isLib && !includeLibrary
        const isLocked = wrapperLocked || hasClassToken(child.attrs, 'locked') || /\bdata-locked\s*=\s*["']true["']/i.test(child.attrs)
        const inner = (!explicitHidden && !hideLib && /\bclass\s*=\s*["'][^"']*\bslide\b/i.test(child.attrs))
          ? innerOf(child)
          : null
        const hiddenOnly = inner !== null && isHiddenOnlySlide(inner)
        child._slideMeta = { explicitHidden, isLib, hideLib, isLocked, hiddenOnly, inner, willHide: explicitHidden || hideLib || hiddenOnly }
        slideNodes.push(child)
      }
    }
  }

  const edits = []

  for (let idx = 0; idx < slideNodes.length; idx++) {
    const node = slideNodes[idx]
    const meta = node._slideMeta
    let nextAttrs = node.attrs

    if ((meta.hideLib || meta.hiddenOnly) && !/\bdata-visibility\s*=/i.test(nextAttrs)) {
      nextAttrs = `${nextAttrs} data-visibility="hidden"`
    }
    if (meta.isLib && !hasClassToken(nextAttrs, 'library')) {
      nextAttrs = addClassTokenToAttrs(nextAttrs, 'library')
    }
    if (meta.isLocked) {
      if (!hasClassToken(nextAttrs, 'locked')) {
        nextAttrs = addClassTokenToAttrs(nextAttrs, 'locked')
      }
      if (!/\bdata-locked\s*=/i.test(nextAttrs)) {
        nextAttrs = `${nextAttrs} data-locked="true"`
      }
    }
    if (nextAttrs !== node.attrs) {
      edits.push({ from: node.pos, to: node.tagEnd, text: `<section${nextAttrs}>` })
    }

    if (meta.hiddenOnly) {
      const nextVisible = slideNodes.find((cand, j) => j > idx && !cand._slideMeta.willHide)
      if (nextVisible) {
        edits.push({ from: node.tagEnd, to: node.closePos, text: '' })
        edits.push({
          at: nextVisible.tagEnd,
          text: meta.inner.replace(/\sdata-source-(?:end-)?line="[^"]*"/g, ''),
        })
      }
    } else if (meta.hideLib && !meta.explicitHidden) {
      const { divs } = stripHiddenDivs(innerOf(node))
      if (divs.length > 0) {
        const nextVisible = slideNodes.find((cand, j) => j > idx && !cand._slideMeta.willHide)
        if (nextVisible) {
          edits.push({
            at: nextVisible.tagEnd,
            text: divs.join('\n').replace(/\sdata-source-(?:end-)?line="[^"]*"/g, ''),
          })
        }
      }
    }
  }

  for (const top of roots) {
    if (isSlideSectionAttrs(top.attrs)) continue
    if (/\bdata-visibility\s*=/i.test(top.attrs)) continue
    const visibleChildren = top.children.filter(c => c._slideMeta && !c._slideMeta.willHide)
    if (visibleChildren.length === 0) {
      edits.push({ from: top.pos, to: top.tagEnd, text: `<section${top.attrs} data-visibility="hidden">` })
    }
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

function extractSlideTitle(content, node) {
  const afterSection = content.slice(node.pos, Math.min(node.closeEnd, node.pos + 2000))
  const h1Match = afterSection.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/)
  return h1Match ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : ''
}

/**
 * @param {string} html - Full reveal.js HTML content
 * @returns {{ slides: Array<{index: number, indexh: number, indexv: number, title: string, id: string, fragmentSteps: number, frames: number, sourceLine: number|null, sourceLineIsHeading: boolean|null, sourceKind?: string, locked?: boolean}>, width: number, height: number }}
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

  const content = html.slice(slidesMatch.index + slidesMatch[0].length)
  const roots = parseSectionTree(content)
  const innerOf = node => content.slice(node.tagEnd, node.closePos)

  let slideIndex = 0
  let indexh = -1

  for (const top of roots) {
    const attrs = top.attrs || ''
    const classMatch = attrs.match(/\bclass\s*=\s*["']([^"']*)["']/i)
    const idMatch = attrs.match(/\bid\s*=\s*["']([^"']*)["']/i)
    const cls = classMatch ? classMatch[1] : ''
    const id = idMatch ? idMatch[1] : ''

    if (isSlideSectionAttrs(attrs)) {
      if (hasVisibilityHidden(attrs)) continue
      if (hasClassToken(attrs, 'library')) continue
      const inner = innerOf(top)
      if (isHiddenOnlySlide(inner)) continue
      const isLocked = hasClassToken(attrs, 'locked') || /\bdata-locked\s*=\s*["']true["']/i.test(attrs)
      indexh++
      slides.push(slideEntry(slideIndex++, indexh, 0, extractSlideTitle(content, top), id, inner, cls, isLocked))
    } else {
      if (hasVisibilityHidden(attrs)) continue
      const level1 = top.children.find(c => isSlideSectionAttrs(c.attrs) && hasClassToken(c.attrs, 'level1'))
      if (level1 && hasClassToken(level1.attrs, 'library')) continue
      const wrapperLocked = Boolean(
        level1 && (hasClassToken(level1.attrs, 'locked') || /\bdata-locked\s*=\s*["']true["']/i.test(level1.attrs)),
      )
      let indexv = 0
      for (const child of top.children) {
        const cAttrs = child.attrs || ''
        if (!isSlideSectionAttrs(cAttrs)) continue
        if (hasVisibilityHidden(cAttrs)) continue
        if (hasClassToken(cAttrs, 'library')) continue
        const inner = innerOf(child)
        if (isHiddenOnlySlide(inner)) continue
        const cClassMatch = cAttrs.match(/\bclass\s*=\s*["']([^"']*)["']/i)
        const cIdMatch = cAttrs.match(/\bid\s*=\s*["']([^"']*)["']/i)
        const cCls = cClassMatch ? cClassMatch[1] : ''
        const cId = cIdMatch ? cIdMatch[1] : ''
        const isLocked = wrapperLocked || hasClassToken(cAttrs, 'locked') || /\bdata-locked\s*=\s*["']true["']/i.test(cAttrs)
        if (indexv === 0) indexh++
        slides.push(slideEntry(slideIndex++, indexh, indexv++, extractSlideTitle(content, child), cId, inner, cCls, isLocked))
      }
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
      ...(s.locked ? { locked: true } : {}),
    })),
  }
}
