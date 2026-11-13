// Tests for the view-library prototype. Run: node --test test/frame-text.test.mjs
// Fixtures are hand-built measured blocks in the exact runtime shape the
// walk produces (src/linearizeDeckExport.ts LinearBlock + reflowLines as
// emitted by server/lib/html-injector.mjs:902). No TLDA server, no browser,
// no network: the library is pure, so the fixtures ARE the contract.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  renderFrameTextWithWraps,
  stripWrapTokens,
  wrapSummary,
  frameWrapSummary,
  pictureOrderWarnings,
  pictureLayoutRelations,
  abstractFrame,
  STANDALONE_MATH_PLACEHOLDER,
} from './frame-text.mjs'

// TLDA's own renderedFrameText, copied for the parity test (source:
// mcp-server/lib/deck-capture.mjs:375-383). The test asserts the
// prototype reduces to exactly this when its tokens are stripped.
function renderedFrameText(blocks) {
  return blocks.map((block) => {
    if (!Array.isArray(block.lines) || !block.lines.length) return String(block.text || '')
    const reflow = new Set(block.reflowLines || [])
    return block.lines.map((line, index) => index === 0 ? line : `${reflow.has(index) ? ' ' : '\n'}${line}`).join('')
  }).join('\n\n')
}

// 1. A wrapped bullet IS flagged with [wrapped].
test('wrapped bullet is flagged [wrapped]', () => {
  const blocks = [{
    tag: 'li', id: null,
    text: 'A compound sentence kept whole wraps onto the next line',
    lines: ['A compound sentence kept whole wraps', 'onto the next line'],
    reflowLines: [1],
  }]
  const out = renderFrameTextWithWraps(blocks)
  assert.equal(out, 'A compound sentence kept whole wraps [wrapped] onto the next line')
  assert.equal(wrapSummary(blocks[0]).wraps, 1)
  assert.equal(wrapSummary(blocks[0]).authoredBreaks, 0)
})

// 2. A manual <br> inserted to hide a wrap is NOT counted as a wrap.
//    The measurer records it as an authored break (empty reflowLines on a
//    multi-line block: html-injector.mjs:900-902 comment), so the library
//    must render [break], never [wrapped] — and the summary must expose
//    the all-breaks-authored signature the rater consumes.
test('manual <br> to hide a wrap is an authored [break], not a wrap', () => {
  const blocks = [{
    tag: 'li', id: null,
    text: 'A compound sentence kept whole wraps onto the next line',
    lines: ['A compound sentence kept whole wraps', 'onto the next line'],
    reflowLines: [], // measurer: every break was the author's
  }]
  const out = renderFrameTextWithWraps(blocks)
  assert.equal(out, 'A compound sentence kept whole wraps\n[break]\nonto the next line')
  assert.ok(!out.includes('[wrapped]'))
  const s = wrapSummary(blocks[0])
  assert.equal(s.wraps, 0)
  assert.equal(s.authoredBreaks, 1)
  assert.equal(s.allBreaksAuthored, true)
  assert.equal(s.wrapEvidence, 'measured')
})

// 3. Ellipsis / indent / bullet tokens survive preprocessing.
//    abstractFrame must not strip "..." as punctuation, flatten indent,
//    or drop bullet markers (brief §4: losing any of these is a failed
//    test case, not a clean input).
test('ellipsis, indent and bullet tokens survive preprocessing', () => {
  const frame = {
    blocks: [
      { tag: 'li', id: null, text: 'First the treated group improves...', lines: ['First the treated group improves...'], reflowLines: [] },
      { tag: 'li', id: null, text: '...and the control group does not', lines: ['...and the control group does not'], reflowLines: [] },
    ],
    pictures: [],
    visibleTextRects: [],
  }
  const { text, tokens } = abstractFrame(frame, {
    blockMeta: [{ depth: 0 }, { depth: 1 }],
  })
  assert.ok(text.includes('...'), 'literal ellipsis preserved in text')
  assert.ok(tokens.includes('[bullet]') && tokens.includes('[subbullet]'))
  assert.ok(tokens.includes('[indent:0]') && tokens.includes('[indent:1]'))
  // No depth was invented: with no blockMeta the depth token says unknown.
  const noMeta = abstractFrame(frame)
  assert.ok(noMeta.tokens.includes('[indent:unknown]'))
  assert.ok(!noMeta.tokens.includes('[indent:0]'))
})

// 4. A [MATH] token survives with relations intact.
//    Standalone display math between two bullets, centered per the MD
//    parse: opaque token, standsAlone, centered, bullets before/after,
//    precedes/follows, betweenBullets — and no TeX content anywhere.
test('[MATH] token survives with relations intact', () => {
  const frame = {
    blocks: [
      { tag: 'li', id: null, text: 'The estimator is unbiased', lines: ['The estimator is unbiased'], reflowLines: [] },
      { tag: 'p', id: null, text: STANDALONE_MATH_PLACEHOLDER, lines: [STANDALONE_MATH_PLACEHOLDER], reflowLines: [] },
      { tag: 'li', id: null, text: 'So the sampling distribution is centered', lines: ['So the sampling distribution is centered'], reflowLines: [] },
    ],
    pictures: [],
    visibleTextRects: [],
  }
  const { tokens, math } = abstractFrame(frame, {
    blockMeta: [{ depth: 0 }, { centered: true }, { depth: 0 }],
  })
  assert.equal(math.length, 1)
  const m = math[0]
  assert.equal(m.token, '[MATH]')
  assert.equal(m.standsAlone, true)
  assert.equal(m.centered, true)
  assert.equal(m.position.bulletsBefore, 1)
  assert.equal(m.position.bulletsAfter, 1)
  assert.equal(m.position.betweenBullets, true)
  assert.equal(m.follows, 'li')
  assert.equal(m.precedes, 'li')
  assert.ok(tokens.includes('[MATH]'))
  assert.ok(tokens.includes('[centered]'))
  assert.ok(tokens.join(' ').includes('unbiased')) // prose kept alongside the token
  assert.ok(!JSON.stringify(math).includes('unavailable')) // no placeholder text leaks into the record
  // Without an MD centered hint, centered is 'unknown', never guessed.
  const noHint = abstractFrame(frame, { blockMeta: [{}, {}, {}] })
  assert.equal(noHint.math[0].centered, 'unknown')
})

// 5. pictureOrderWarnings: verbatim TLDA rule, incl. its side-by-side
//    false positive; the improved relation separates the cases.
test('pictureOrderWarnings false-positives side-by-side; relations separate it', () => {
  // Text occupies the right half (x 700-1200, y 100-300); picture the
  // left half (x 0-600, y 100-300): side by side, same vertical band.
  const textRects = [{ left: 700, right: 1200, top: 100, bottom: 300 }]
  const pictures = [{ tag: 'img', id: null, alt: null, kind: 'picture', figureIndex: null, pictureIndex: 0, elementIdentity: 1, layoutRect: { x: 0, y: 100, left: 0, right: 600, top: 100, bottom: 300, width: 600, height: 200 } }]
  const warnings = pictureOrderWarnings(textRects, pictures)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0], 'WARNING: Picture 1 is not above all text on this slide.')
  const rels = pictureLayoutRelations(textRects, pictures)
  assert.equal(rels[0].relation, 'besideText')
  assert.equal(rels[0].tldaWarning, true)
  // A picture genuinely above all text passes both.
  const above = [{ ...pictures[0], layoutRect: { x: 0, y: 0, left: 0, right: 600, top: 0, bottom: 80, width: 600, height: 80 } }]
  assert.equal(pictureOrderWarnings(textRects, above).length, 0)
  assert.equal(pictureLayoutRelations(textRects, above)[0].relation, 'aboveAllText')
  // A picture stacked below text is belowText, not besideText.
  const below = [{ ...pictures[0], layoutRect: { x: 0, y: 400, left: 0, right: 600, top: 400, bottom: 600, width: 600, height: 200 } }]
  assert.equal(pictureLayoutRelations(textRects, below)[0].relation, 'belowText')
})

// 6. Parity: stripping this library's tokens reproduces TLDA's
//    renderedFrameText exactly (same blocks, same text, only the
//    wrap/authored distinction added).
test('stripping tokens reproduces TLDA renderedFrameText exactly', () => {
  const blocks = [
    { tag: 'h2', id: null, text: 'Sampling', lines: ['Sampling'], reflowLines: [] },
    { tag: 'li', id: null, text: 'a b c d', lines: ['a b', 'c d'], reflowLines: [1] },
    { tag: 'li', id: null, text: 'e f g h', lines: ['e f', 'g h'], reflowLines: [] },
    { tag: 'p', id: null, text: 'no lines here', lines: [], reflowLines: [] },
  ]
  assert.equal(stripWrapTokens(renderFrameTextWithWraps(blocks)), renderedFrameText(blocks))
})

// 7. Missing reflowLines: no [wrapped] is invented; evidence is 'missing'.
test('missing reflowLines invents no wrap', () => {
  const blocks = [{ tag: 'li', id: null, text: 'a b', lines: ['a', 'b'] }]
  const out = renderFrameTextWithWraps(blocks)
  assert.ok(!out.includes('[wrapped]'))
  assert.equal(wrapSummary(blocks[0]).wrapEvidence, 'missing')
  assert.equal(frameWrapSummary(blocks).blocksWithMissingEvidence, 1)
})

// 8. abstractFrame end-to-end: picture-above-text base slide.
test('base slide abstracts to [IMG] then bullets', () => {
  const frame = {
    blocks: [
      { tag: 'li', id: null, text: 'Short sentence', lines: ['Short sentence'], reflowLines: [] },
      { tag: 'li', id: null, text: 'Another short sentence that wraps here', lines: ['Another short sentence that', 'wraps here'], reflowLines: [1] },
    ],
    pictures: [{ tag: 'img', id: null, alt: null, kind: 'figure', figureIndex: 0, pictureIndex: 0, elementIdentity: 1, layoutRect: { x: 0, y: 0, left: 0, right: 600, top: 0, bottom: 80, width: 600, height: 80 } }],
    visibleTextRects: [{ left: 0, right: 1200, top: 100, bottom: 200 }],
  }
  const { tokens, images } = abstractFrame(frame, { blockMeta: [{ depth: 0 }, { depth: 0 }] })
  assert.equal(tokens[0], '[IMG]')
  assert.equal(images[0].pictureAboveText, true)
  assert.ok(tokens.join(' ').includes('[wrapped]'))
  assert.equal(frameWrapSummary(frame.blocks).wraps, 1)
})

// 9. Slide title (h1/h2 or isTitle) does NOT count as text above a figure,
//    whereas non-title prose/bullets between the title and figure ARE flagged
//    as belowText / textAboveFigureForbidden.
test('slide title does not count as text above figure; body text above figure is forbidden', () => {
  const pictures = [{
    tag: 'img', id: null, alt: null, kind: 'figure', figureIndex: 0, pictureIndex: 0, elementIdentity: 1,
    layoutRect: { x: 0, y: 100, left: 0, right: 600, top: 100, bottom: 320, width: 600, height: 220 },
  }]
  // Title at top (20..70), picture below title (100..320), body bullet below picture (350..420)
  const titleThenFigureThenBody = [
    { left: 0, right: 800, top: 20, bottom: 70, tag: 'h2', isTitle: true },
    { left: 0, right: 800, top: 350, bottom: 420, tag: 'li' },
  ]
  assert.equal(pictureOrderWarnings(titleThenFigureThenBody, pictures).length, 0)
  const cleanRel = pictureLayoutRelations(titleThenFigureThenBody, pictures)[0]
  assert.equal(cleanRel.relation, 'aboveAllText')
  assert.equal(cleanRel.tldaWarning, false)
  assert.equal(cleanRel.textAboveFigureForbidden, false)

  // Title at top (20..70), body bullet between title and picture (75..95), picture below (100..320)
  const titleThenBulletThenFigure = [
    { left: 0, right: 800, top: 20, bottom: 70, tag: 'h2', isTitle: true },
    { left: 0, right: 800, top: 75, bottom: 95, tag: 'li' },
  ]
  assert.equal(pictureOrderWarnings(titleThenBulletThenFigure, pictures).length, 1)
  const forbiddenRel = pictureLayoutRelations(titleThenBulletThenFigure, pictures)[0]
  assert.equal(forbiddenRel.relation, 'belowText')
  assert.equal(forbiddenRel.tldaWarning, true)
  assert.equal(forbiddenRel.textAboveFigureForbidden, true)
})
