import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { foldEffect, foldGutter } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { foldToDepth, unfoldToFull } from '../src/shapes/source-editor-fold'

// A wrapped line: one logical line laid out as three visual rows of 22 px.
// The caret sits on the last visual row, 44 px below the block's top. The
// fold's cursor preservation must measure that caret row, because the restore
// scrolls that same row; measuring the block's top moves the text up by the
// wrapped rows.
const ROW = 22
const SCROLLER_TOP = 100
const BLOCK_TOP = 200
const CARET_TOP = SCROLLER_TOP + BLOCK_TOP + 2 * ROW

function captureScroll(doc: string, head: number, op: 'fold' | 'unfold', coords: { top: number } | null = { top: CARET_TOP }) {
  // Depth 2: the caret-holding section stays open, so the fold that carries
  // the scroll is a real one. Unfolding starts from a real fold for the same
  // reason: an empty replacement dispatches nothing, so there is no scroll
  // to capture from one.
  let state = EditorState.create({
    doc,
    selection: { anchor: head },
    extensions: [markdown({ base: markdownLanguage }), foldGutter()],
  })
  if (op === 'unfold') {
    const slideA = state.doc.line(5)
    state = state.update({ effects: foldEffect.of({ from: slideA.to, to: state.doc.length }) }).state
  }
  let spec: { effects?: Array<{ value?: unknown }> } | null = null
  const view = {
    state,
    scrollDOM: { scrollTop: 100, getBoundingClientRect: () => ({ top: SCROLLER_TOP, height: 600 }) },
    documentTop: SCROLLER_TOP,
    lineBlockAt: () => ({ top: BLOCK_TOP }),
    coordsAtPos: () => coords,
    dispatch: (s: typeof spec) => { spec = s },
  }
  if (op === 'fold') foldToDepth(view as never, 2)
  else unfoldToFull(view as never)
  assert.ok(spec?.effects?.length, 'the fold dispatches its cursor-keeping scroll')
  // replaceFolds appends the cursor-keeping scroll after the fold effects.
  return spec.effects[spec.effects.length - 1].value as { y: string; yMargin: number }
}

const deck = ['# Section one', '', 'a very long bullet line that wraps onto later visual rows', '', '## Slide A', '', 'slide body'].join('\n')

test('folding keeps the caret’s own visual row, not the logical line’s top', () => {
  const scroll = captureScroll(deck, deck.indexOf('wraps'), 'fold')
  assert.equal(scroll.y, 'start')
  assert.equal(scroll.yMargin, CARET_TOP - SCROLLER_TOP)
})

test('unfolding keeps the caret’s own visual row too', () => {
  const scroll = captureScroll(deck, deck.indexOf('wraps'), 'unfold')
  assert.equal(scroll.y, 'start')
  assert.equal(scroll.yMargin, CARET_TOP - SCROLLER_TOP)
})

test('an unmeasurable caret falls back to the logical line’s top', () => {
  const scroll = captureScroll(deck, deck.indexOf('wraps'), 'fold', null)
  assert.equal(scroll.y, 'start')
  assert.equal(scroll.yMargin, BLOCK_TOP)
})
