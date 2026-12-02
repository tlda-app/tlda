import test from 'node:test'
import assert from 'node:assert/strict'
import { placeBesidePaper, BESIDE_PAPER_GAP } from '../src/loaders/besidePaper.ts'
import type { SvgPage } from '../src/loaders/types.ts'

class Box { constructor(public x: number, public y: number, public w: number, public h: number) {} }

const page = (x: number, y: number, w: number, h: number, extra: Partial<SvgPage> = {}) =>
  ({ src: '', bounds: new Box(x, y, w, h), width: w, height: h, shapeId: 'shape:x', assetId: 'asset:x', tldrawPageId: 'page:own', ...extra }) as unknown as SvgPage

test("the paper's Lean goes on the paper's page, past the compare slot; other parts keep their own page", () => {
  const paper = [page(0, 0, 800, 1000), page(0, 1040, 800, 1000)]
  const lean = page(0, 0, 720, 3000, { tldaRole: 'paper-lean' })
  const notes = page(0, 0, 720, 900)
  const [placedLean, placedNotes] = placeBesidePaper([lean, notes], paper, 'page:paper')
  assert.equal(placedLean.tldrawPageId, 'page:paper')
  assert.equal(placedLean.bounds.x, 800 + BESIDE_PAPER_GAP + 800 + BESIDE_PAPER_GAP)
  assert.equal(placedLean.bounds.y, 0)
  assert.equal(placedNotes, notes)
  assert.deepEqual(placeBesidePaper([lean], paper, null), [lean])
})
