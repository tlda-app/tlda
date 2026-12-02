import test from 'node:test'
import assert from 'node:assert/strict'
import { placeBesidePaper, stackBesidePaper, BESIDE_PAPER_GAP } from '../src/loaders/besidePaper.ts'
import type { SvgPage } from '../src/loaders/types.ts'

class Box { constructor(public x: number, public y: number, public w: number, public h: number) {} }

const page = (x: number, y: number, w: number, h: number, extra: Partial<SvgPage> = {}) =>
  ({ src: '', bounds: new Box(x, y, w, h), width: w, height: h, shapeId: 'shape:x', assetId: 'asset:x', tldrawPageId: 'page:own', ...extra }) as unknown as SvgPage

// Three paper pages, 1000 tall with a 40 gap: tops at 0, 1040, 2080.
const paper = [0, 1, 2].map(i => page(0, i * 1040, 800, 1000, { targetName: 'main', pageInTarget: i + 1 }))

test("each section of the paper's Lean sits level with its page, right beside the paper, and clears an open compare column", () => {
  const p1 = page(0, 0, 720, 300, { tldaRole: 'paper-lean', paperPage: { target: 'main', page: 1 } })
  const p3 = page(0, 0, 720, 300, { tldaRole: 'paper-lean', paperPage: { target: 'main', page: 3 } })
  const notes = page(0, 0, 720, 900)
  const [a, b, other] = placeBesidePaper([p1, p3, notes], paper, 'page:paper')
  assert.equal(a.tldrawPageId, 'page:paper')
  assert.equal(a.bounds.x, 800 + BESIDE_PAPER_GAP)
  assert.deepEqual([a.bounds.y, b.bounds.y], [0, 2080])
  assert.equal(other, notes)
  assert.deepEqual(placeBesidePaper([p1], paper, null), [p1])
  const [shifted] = placeBesidePaper([p1], paper, 'page:paper', { compareColumnRight: 1648 })
  assert.equal(shifted.bounds.x, 1648 + BESIDE_PAPER_GAP)
})

test('a section longer than its page pushes the next one down, and only as far as it must', () => {
  assert.deepEqual(stackBesidePaper([0, 1040, 2080], [1500, 200, 200], 0), [0, 1500 + BESIDE_PAPER_GAP, 2080])
  assert.deepEqual(stackBesidePaper([0, null], [100, 100], 0), [0, 100 + BESIDE_PAPER_GAP])
})
