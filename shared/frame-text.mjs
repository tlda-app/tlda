// Shared frame-text library for slide measurement and diagnostics.
//
// Purpose: pure text-assembly and picture-layout relation helpers shared
// across slide diagnostics consumers:
//   - renderFrameTextWithWraps() preserves the distinction between browser
//     reflow wraps ([wrapped]) and authored line breaks ([break]).
//   - pictureOrderWarnings() ports src/linearizeDeckExport.ts:324-334.
//   - pictureLayoutRelations() separates aboveAllText, besideText, belowText,
//     and overlapsText using both vertical and horizontal bounds, while
//     ensuring slide titles (h1/h2 / isTitle) never count as text above a figure.
//   - abstractFrame() tokenizes a measured frame into annotated Markdown.
//
// This file is pure: no Node imports, no DOM, no Reveal, no Playwright.
//
// Inputs are the measured shapes the walk already produces at runtime:
//   block   = { tag, id, text, lines: string[], reflowLines?: number[] }
//   picture = { tag, id, alt, kind: 'figure'|'picture', figureIndex,
//               pictureIndex, elementIdentity, layoutRect?: {x,y,left,right,
//               top,bottom,width,height} }
//   textRect = { left, right, top, bottom }
// Those shapes are defined in src/linearizeDeckExport.ts:44-110, except
// that the LinearBlock interface there (lines 59-66) does NOT declare
// reflowLines even though the bridge emits it at runtime
// (server/lib/html-injector.mjs:902, gated on pictureLayoutRequest, which
// the walk always sets: linearizeDeckExport.ts measureFrame posts
// includePictureLayout: true). This library reads the runtime field and
// treats a missing reflowLines as "wrap evidence missing", never as "no wraps".
//
// Token vocabulary (brief §4): [wrapped], [break], [ellipsis] is NOT a
// separate token here — ellipsis stays literal "..." / "…" in the text and
// is preserved verbatim by every function in this file; [indent:0],
// [indent:1], [bullet], [subbullet], [centered], [MATH], [IMG].
// Display math is opaque: its TeX is never tokenized (brief §10).

export const WRAP_TOKEN = '[wrapped]'
export const BREAK_TOKEN = '[break]'
export const MATH_TOKEN = '[MATH]'
export const IMG_TOKEN = '[IMG]'

// The exact placeholder the bridge emits for standalone rendered math whose
// glyph text is unavailable:
//   server/lib/html-injector.mjs:561
//   values.push('[visible standalone math; rendered glyph text unavailable]')
export const STANDALONE_MATH_PLACEHOLDER =
  '[visible standalone math; rendered glyph text unavailable]'

// ---------------------------------------------------------------------------
// renderFrameTextWithWraps
// ---------------------------------------------------------------------------
//
// Same contract as renderedFrameText
// (mcp-server/lib/deck-capture.mjs:375-383) except the reflow/authored
// distinction is KEPT instead of erased:
//   - a boundary whose index is in block.reflowLines joins with
//     ` [wrapped] `  (inline: the words stay one logical line, the token
//     marks the point where the renderer wrapped);
//   - any other boundary joins with `\n[break]\n` (an authored break:
//     a <br> in source, a bullet/subbullet move, or any break the author
//     chose — including a manual <br> an agent inserted to hide a wrap);
//   - blocks with no lines fall back to block.text, exactly as TLDA does.
// Blocks are joined with '\n\n', exactly as TLDA does.
//
// Anti-gaming note: this function does not re-derive wrap vs break from
// the text — it TRUSTS block.reflowLines. The distinction is made upstream
// by the measurer: a layout-participating <br> opens a new authored
// segment (html-injector.mjs:711-737, breaksLayoutLine at :493-503), and a
// boundary is reflow iff the next line starts in the same-or-earlier
// segment than the previous line ended in (:835-848). A manual <br>
// therefore arrives here as an authored boundary and is rendered [break],
// never [wrapped]. A consumer that wants to catch the gaming pattern
// ("short lines produced by manual breaks") should use wrapSummary()
// below: wraps == 0 with authoredBreaks > 0 on a multi-line block.
//
// Missing evidence: if block.reflowLines is absent (old walk, chapter
// view — the chapter path never sets it, html-injector.mjs:902 gates on
// pictureLayoutRequest), boundaries are rendered as [break] and the
// block is reported as wrapEvidence: 'missing' by wrapSummary(). The
// library never invents a [wrapped] token it did not measure.
export function renderFrameTextWithWraps(blocks, options = {}) {
  const wrapToken = options.wrapToken ?? WRAP_TOKEN
  const breakToken = options.breakToken ?? BREAK_TOKEN
  if (!Array.isArray(blocks)) return ''
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') return ''
    if (!Array.isArray(block.lines) || !block.lines.length) {
      return String(block.text ?? '')
    }
    const reflow = new Set(
      Array.isArray(block.reflowLines)
        ? block.reflowLines.filter((n) => Number.isInteger(n))
        : [],
    )
    return block.lines
      .map((line, index) => {
        if (index === 0) return String(line)
        return reflow.has(index)
          ? ` ${wrapToken} ${String(line)}`
          : `\n${breakToken}\n${String(line)}`
      })
      .join('')
  }).join('\n\n')
}

// Parity helper (used by the tests, and by any migration check): strip the
// tokens this file adds and you must get renderedFrameText's output back
// exactly. If this ever fails, the library has drifted from TLDA's text.
export function stripWrapTokens(annotated, options = {}) {
  const wrapToken = options.wrapToken ?? WRAP_TOKEN
  const breakToken = options.breakToken ?? BREAK_TOKEN
  return String(annotated ?? '')
    .split(` ${wrapToken} `).join(' ')
    .split(`\n${breakToken}\n`).join('\n')
}

// Per-block wrap accounting. Pure reading of lines[] + reflowLines[].
export function wrapSummary(block) {
  if (!block || typeof block !== 'object') {
    return { lines: 0, wraps: 0, authoredBreaks: 0, wrapEvidence: 'missing', allBreaksAuthored: false }
  }
  const lines = Array.isArray(block.lines) ? block.lines.length : 0
  const hasReflow = Array.isArray(block.reflowLines)
  const reflow = new Set(hasReflow ? block.reflowLines.filter((n) => Number.isInteger(n) && n >= 1 && n < lines) : [])
  const wraps = reflow.size
  const authoredBreaks = Math.max(0, lines - 1 - wraps)
  return {
    lines,
    wraps,
    authoredBreaks,
    // 'measured' only when the measurer actually supplied the list.
    // An empty array on a multi-line block is measured evidence: every
    // break was the author's (html-injector.mjs:900-902 comment).
    wrapEvidence: hasReflow ? 'measured' : 'missing',
    // The linter-gaming signature: the block was split into short lines
    // but NONE of the splits is a reflow. On its own this is not proof
    // of gaming (David also writes short lines deliberately); it is the
    // feature the rater's grammar consumes, not a verdict.
    allBreaksAuthored: lines > 1 && wraps === 0 && hasReflow,
  }
}

export function frameWrapSummary(blocks) {
  const perBlock = (Array.isArray(blocks) ? blocks : []).map(wrapSummary)
  return {
    blocks: perBlock.length,
    lines: perBlock.reduce((n, b) => n + b.lines, 0),
    wraps: perBlock.reduce((n, b) => n + b.wraps, 0),
    authoredBreaks: perBlock.reduce((n, b) => n + b.authoredBreaks, 0),
    blocksWithMissingEvidence: perBlock.filter((b) => b.wrapEvidence === 'missing').length,
    blocksAllBreaksAuthored: perBlock.filter((b) => b.allBreaksAuthored).length,
    perBlock,
  }
}

// ---------------------------------------------------------------------------
// pictureOrderWarnings — verbatim port of TLDA's only rendered-slide rule
// ---------------------------------------------------------------------------
//
// Source: src/linearizeDeckExport.ts:324-334 (with validLayoutRect at
// :314-316). Copied character-for-character in logic, including the
// message string, so existing warnings stay byte-identical. Do NOT
// "fix" this function: the fix lives in pictureLayoutRelations() below,
// and the rater needs both the TLDA verdict and the improved one to
// compare against David's decks.
//
// Known limit (from the code's own comment at :320-323 and Phase 0 §3.2):
// vertical bounds alone. A picture beside text still fails — "side-by-side
// or overlapping pictures are not above all of the slide's text" — so a
// normal side-by-side figure+text layout trips the rule (false positive).
// Conversely it cannot name the offending text or distinguish a caption
// (captions count as body text: visibleTextRects include them).
export function isSlideTitleRect(rect) {
  if (!rect || typeof rect !== 'object') return false
  if (rect.isTitle === true) return true
  const tag = typeof rect.tag === 'string' ? rect.tag.toLowerCase() : ''
  return tag === 'h1' || tag === 'h2'
}

export function pictureOrderWarnings(textRects, pictures) {
  const textTops = (Array.isArray(textRects) ? textRects : [])
    .filter((rect) => validLayoutRect(rect) && !isSlideTitleRect(rect))
    .map((rect) => rect.top)
  if (!textTops.length) return []
  return (Array.isArray(pictures) ? pictures : []).flatMap((picture, index) => {
    if (!validLayoutRect(picture?.layoutRect)) return []
    if (!textTops.some((textTop) => picture.layoutRect.bottom > textTop)) return []
    return [`WARNING: Picture ${index + 1} is not above all text on this slide.`]
  })
}

export function validLayoutRect(rect) {
  return !!rect && Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.bottom >= rect.top
}

// Improved geometry (NEW logic, not TLDA's): use the horizontal extents
// that visibleTextRects already carry (LinearTextRect has left/right,
// linearizeDeckExport.ts:67) to separate the cases the vertical-only
// rule conflates. Slide title rects (h1/h2 or isTitle: true) never count
// as text above a figure. Per picture:
//   aboveAllText — passes TLDA's rule (bottom above every non-title text top).
//   besideText   — fails the vertical rule BUT every text range it
//                  vertically overlaps is horizontally disjoint from it
//                  (the side-by-side layout TLDA false-positives on).
//   belowText    — fails the vertical rule and sits below non-title body
//                  text/bullets (text between title and figure: forbidden).
//   overlapsText — geometric overlap with some text rect (strongest case).
// A picture with no valid layoutRect reports relation 'unknown'.
export function pictureLayoutRelations(textRects, pictures) {
  const rects = (Array.isArray(textRects) ? textRects : [])
    .filter((rect) => validLayoutRect(rect) && !isSlideTitleRect(rect))
  return (Array.isArray(pictures) ? pictures : []).map((picture, index) => {
    const rect = picture?.layoutRect
    if (!validLayoutRect(rect)) {
      return {
        picture: index + 1,
        kind: picture?.kind ?? null,
        relation: 'unknown',
        tldaWarning: false,
        textAboveFigureForbidden: false,
      }
    }
    const tldaWarning = rects.length > 0 && rects.some((r) => rect.bottom > r.top)
    if (!tldaWarning) {
      return {
        picture: index + 1,
        kind: picture?.kind ?? null,
        relation: 'aboveAllText',
        tldaWarning: false,
        textAboveFigureForbidden: false,
      }
    }
    const overlaps = rects.some((r) =>
      rect.left < r.right && r.left < rect.right && rect.top < r.bottom && r.top < rect.bottom)
    if (overlaps) {
      return {
        picture: index + 1,
        kind: picture?.kind ?? null,
        relation: 'overlapsText',
        tldaWarning: true,
        textAboveFigureForbidden: true,
      }
    }
    // Fails vertical rule, no geometric overlap: either genuinely below
    // some text (stacked) or beside it.
    // A text rect in a different `.column` of the same `.columns` group
    // (or sharing the vertical band while horizontally disjoint) is beside
    // the picture; any non-sibling-column text rect whose bottom is at/above
    // the picture top makes the picture `belowText` (forbidden).
    const offendingAbove = rects.find((r) => {
      if (r.bottom > rect.top) return false
      if (
        r.columnGroup != null &&
        picture?.columnGroup != null &&
        r.columnGroup === picture.columnGroup &&
        r.columnIndex !== picture?.columnIndex
      ) {
        return false
      }
      return true
    })
    const isSiblingColumnBeside = rects
      .filter((r) => rect.bottom > r.top)
      .every(
        (r) =>
          (r.columnGroup != null &&
            picture?.columnGroup != null &&
            r.columnGroup === picture.columnGroup &&
            r.columnIndex !== picture?.columnIndex) ||
          (rect.top < r.bottom && r.top < rect.bottom),
      )
    const relation = !offendingAbove && isSiblingColumnBeside ? 'besideText' : 'belowText'
    return {
      picture: index + 1,
      kind: picture?.kind ?? null,
      relation,
      tldaWarning: true,
      textAboveFigureForbidden: relation === 'belowText',
      offendingTextRect: offendingAbove || null,
    }
  })
}

// ---------------------------------------------------------------------------
// abstractFrame — tokenize one measured frame into annotated Markdown
// ---------------------------------------------------------------------------
//
// Input: a LinearFrame-like object (linearizeDeckExport.ts:111-149):
//   { blocks, pictures, visibleTextRects?, warnings?, slideIndex?, frame? }
// plus optional per-block source-MD metadata, in block order:
//   blockMeta[i] = { depth?: 0|1, centered?: boolean, isDisplayMath?: boolean,
//                    ellipsis?: boolean }
//   (depth/centering come from the SOURCE MD parse — the measurer does not
//   record bullet depth and does not measure centering; see DESIGN.md §3.
//   When a field is absent the token stream says so ('unknown') instead of
//   guessing. Ellipsis needs no flag: literal "..." / "…" in the text is
//   preserved verbatim by every function here and is therefore already a
//   token in the stream, per brief §4.)
//
// Output: { tokens: string[], text: string, math: [...], images: [...] }
//   tokens — the annotated-Markdown token stream for the grammar:
//     [IMG] / [MATH] / [bullet] / [subbullet] / [indent:0] / [indent:1] /
//     [centered] / [wrapped] / [break], interleaved with the words.
//   text   — tokens joined as the annotated-Markdown document.
//   math   — one relational record per [MATH]: position relative to
//            bullets, standsAlone, centered, precedes/follows (brief §4:
//            relations, not TeX content — the TeX is never read).
//   images — one relational record per [IMG], incl. pictureAboveText.
//
// Ordering rule for [IMG]: the walk gives pictures in document order and
// blocks in document order but no interleaving between them (deck
// requests carry no per-block rect — html-injector.mjs only adds rect
// for widened/chapter requests). So placement is by the picture/text
// relation, not by source order: pictures that are above all text open
// the frame (picture-first slide, David's base slide); any other picture
// is emitted after the bullets with a [layout:picture-below-text] or
// [layout:picture-beside-text] token. This is honest about what the
// measurement supports; exact interleaving needs per-block rects (open
// question in README).
export function abstractFrame(frame, options = {}) {
  const blocks = Array.isArray(frame?.blocks) ? frame.blocks : []
  const pictures = Array.isArray(frame?.pictures) ? frame.pictures : []
  const textRects = Array.isArray(frame?.visibleTextRects) ? frame.visibleTextRects : []
  const blockMeta = Array.isArray(options.blockMeta) ? options.blockMeta : []
  const relations = pictureLayoutRelations(textRects, pictures)

  const tokens = []
  const math = []
  const images = []

  // --- images first when they are above all text (base slide) ---
  const abovePictures = relations.filter((r) => r.relation === 'aboveAllText')
  const otherPictures = relations.filter((r) => r.relation !== 'aboveAllText')
  for (const rel of abovePictures) {
    const pic = pictures[rel.picture - 1] || {}
    tokens.push(IMG_TOKEN)
    images.push({
      token: IMG_TOKEN,
      picture: rel.picture,
      kind: pic.kind ?? rel.kind,
      position: 'above-text',
      pictureAboveText: true,
      relation: rel.relation,
      tldaWarning: false,
    })
  }
  if (abovePictures.length && blocks.length) tokens.push('[layout:picture-above-text]')

  // --- blocks in measured order ---
  let bulletsBefore = 0
  blocks.forEach((block, i) => {
    const meta = blockMeta[i] || {}
    const text = String(block?.text ?? '')
    const isMathBlock = meta.isDisplayMath === true
      || text.includes(STANDALONE_MATH_PLACEHOLDER)
      || (text.trim() === '' && false)
    const isStandaloneMath = isMathBlock
      && text.replace(STANDALONE_MATH_PLACEHOLDER, '').trim() === ''
    const tag = block?.tag ?? ''

    if (isMathBlock) {
      // Display math is ONE opaque token. Relations only; TeX never read.
      const bulletsAfter = blocks.slice(i + 1).filter((b) => b?.tag === 'li').length
      const record = {
        token: MATH_TOKEN,
        blockIndex: i,
        standsAlone: isStandaloneMath,
        // Centering is NOT measured (Phase 0 §1.2). It comes from the MD
        // parse when supplied, else 'unknown' — never guessed from the
        // render, because the bridge drops the per-word `left` it
        // computes (html-injector.mjs:777, left recorded then discarded).
        centered: meta.centered === true ? true : meta.centered === false ? false : 'unknown',
        position: {
          bulletsBefore,
          bulletsAfter,
          isFirstBlock: i === 0,
          isLastBlock: i === blocks.length - 1,
          betweenBullets: bulletsBefore > 0 && bulletsAfter > 0,
        },
        precedes: blocks[i + 1] ? String(blocks[i + 1].tag ?? '') : null,
        follows: blocks[i - 1] ? String(blocks[i - 1].tag ?? '') : null,
      }
      math.push(record)
      if (record.centered === true) tokens.push('[centered]')
      tokens.push(MATH_TOKEN)
      return
    }

    // Bullet / heading / paragraph block.
    if (tag === 'li') {
      const depth = meta.depth
      if (depth === 1) {
        tokens.push('[subbullet]', '[indent:1]')
      } else if (depth === 0) {
        tokens.push('[bullet]', '[indent:0]')
      } else {
        // Depth is not measured (blocks are flat li entries). Say so.
        tokens.push('[bullet]', '[indent:unknown]')
      }
      bulletsBefore += 1
    } else if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
      tokens.push('[heading]')
    }
    if (meta.centered === true) tokens.push('[centered]')
    // The bullet's own words, with [wrapped]/[break] inline and any
    // literal ellipsis preserved verbatim (never stripped as punctuation).
    tokens.push(renderFrameTextWithWraps([block], options))
  })

  // --- remaining pictures, after the bullets, with their relation named ---
  for (const rel of otherPictures) {
    const pic = pictures[rel.picture - 1] || {}
    tokens.push(rel.relation === 'besideText' ? '[layout:picture-beside-text]' : '[layout:picture-below-text]')
    tokens.push(IMG_TOKEN)
    images.push({
      token: IMG_TOKEN,
      picture: rel.picture,
      kind: pic.kind ?? rel.kind,
      position: rel.relation === 'besideText' ? 'beside-text' : 'below-text',
      pictureAboveText: false,
      relation: rel.relation,
      tldaWarning: rel.tldaWarning,
    })
  }

  return { tokens, text: tokens.join('\n'), math, images }
}
