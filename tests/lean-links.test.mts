import test from 'node:test'
import assert from 'node:assert/strict'
import { checkLeanLinks, installLeanLinks, linkOf } from '../src/leanLinks.ts'
import { htmlIframeElements } from '../src/htmlIframeRegistry.ts'

// A minimal editor: shapes in a map, side-effect handlers called on writes.
function fakeEditor() {
  const shapes = new Map<string, any>()
  const after: Record<string, Function[]> = { change: [], delete: [], page: [] }
  let hovered: string | null = null
  const hinting: string[][] = []
  const editor: any = {
    shapes, hinting,
    getShape: (id: string) => shapes.get(id),
    getCurrentPageShapes: () => [...shapes.values()],
    run: (fn: () => void) => fn(),
    updateShape: (partial: any) => {
      const before = shapes.get(partial.id)
      const next = { ...before, ...partial, props: { ...before.props, ...(partial.props || {}) }, meta: partial.meta ?? before.meta }
      shapes.set(partial.id, next)
      for (const h of after.change) h(before, next)
    },
    deleteShape: (id: string) => { const s = shapes.get(id); shapes.delete(id); for (const h of after.delete) h(s) },
    getHoveredShapeId: () => hovered,
    hover: (id: string | null) => { hovered = id; for (const h of after.page) h() },
    setHintingShapes: (ids: string[]) => hinting.push(ids),
    store: { sideEffects: {
      registerAfterChangeHandler: (kind: string, h: Function) => { (kind === 'shape' ? after.change : after.page).push(h); return () => {} },
      registerAfterDeleteHandler: (_: string, h: Function) => { after.delete.push(h); return () => {} },
    } },
  }
  shapes.set('shape:paper', { id: 'shape:paper', type: 'svg-page', props: {}, meta: {} })
  shapes.set('shape:lean', { id: 'shape:lean', type: 'html-page', props: { url: '/docs/p/manuscript-paper-lean/manuscript-p8.html' }, meta: {} })
  shapes.set('shape:notes', { id: 'shape:notes', type: 'html-page', props: { url: '/docs/p/notes.html' }, meta: {} })
  return editor
}
// A highlight drawn, then snapped: the snap writes where it is.
function highlight(editor: any, id: string, color: string, where: Record<string, unknown>) {
  editor.shapes.set(id, { id, type: 'highlight', props: { color }, meta: {} })
  editor.updateShape({ id, type: 'highlight', meta: where })
}

test('a blue span on the paper and a blue span in the Lean become a pair, both green', () => {
  const editor = fakeEditor()
  installLeanLinks(editor)
  highlight(editor, 'shape:h1', 'blue', { pageShapeId: 'shape:paper', highlightText: 'D ⊥ Y(0) | G' })
  highlight(editor, 'shape:h2', 'blue', { htmlPageShapeId: 'shape:lean', highlightText: 'ind : D ⟂ᵢ Y i' })
  const a = linkOf(editor.getShape('shape:h1')), b = linkOf(editor.getShape('shape:h2'))
  assert.equal(a?.partner, 'shape:h2')
  assert.equal(b?.partner, 'shape:h1')
  assert.deepEqual([a?.side, b?.side, a?.number, b?.number], ['paper', 'lean', 1, 1])
  assert.deepEqual([editor.getShape('shape:h1').props.color, editor.getShape('shape:h2').props.color], ['green', 'green'])
  // The next pair gets the next number; two spans on one side do not pair.
  highlight(editor, 'shape:h3', 'blue', { htmlPageShapeId: 'shape:lean', highlightText: 'label' })
  highlight(editor, 'shape:h4', 'blue', { htmlPageShapeId: 'shape:lean', highlightText: 'binary' })
  assert.equal(linkOf(editor.getShape('shape:h4')), null)
  highlight(editor, 'shape:h5', 'blue', { pageShapeId: 'shape:paper', highlightText: 'π = E[D | G]' })
  assert.equal(linkOf(editor.getShape('shape:h5'))?.number, 2)
  assert.equal(linkOf(editor.getShape('shape:h5'))?.partner, 'shape:h4')
  // A span outside the paper and its Lean never pairs.
  highlight(editor, 'shape:h6', 'blue', { htmlPageShapeId: 'shape:notes', highlightText: 'x' })
  assert.equal(linkOf(editor.getShape('shape:h6')), null)
})

test('recolouring one end judges the pair; deleting one end frees the other; hovering outlines the partner', () => {
  const editor = fakeEditor()
  installLeanLinks(editor)
  highlight(editor, 'shape:p', 'blue', { pageShapeId: 'shape:paper', highlightText: 'Assumptions 2.1–2.3' })
  highlight(editor, 'shape:l', 'blue', { htmlPageShapeId: 'shape:lean', highlightText: 'OutcomeRow' })
  editor.updateShape({ id: 'shape:l', type: 'highlight', props: { color: 'yellow' } })
  assert.equal(editor.getShape('shape:p').props.color, 'yellow')
  assert.deepEqual([linkOf(editor.getShape('shape:p'))?.judged, linkOf(editor.getShape('shape:l'))?.judged], ['not-quite', 'not-quite'])
  editor.hover('shape:p')
  assert.deepEqual(editor.hinting.at(-1), ['shape:l'])
  editor.hover(null)
  assert.deepEqual(editor.hinting.at(-1), [])
  editor.deleteShape('shape:l')
  assert.equal(linkOf(editor.getShape('shape:p')), null)
  assert.equal(editor.getShape('shape:p').props.color, 'blue')
})

test('a pair lapses when either end no longer reads as it did, and recolouring confirms it again', async () => {
  const editor = fakeEditor()
  installLeanLinks(editor)
  highlight(editor, 'shape:p', 'blue', { pageShapeId: 'shape:paper', highlightText: 'bounded', sourceLines: [{ anchored: true, file: '/srv/projects/p/source/main.tex', line: 3, content: 'is bounded' }] })
  highlight(editor, 'shape:l', 'blue', { htmlPageShapeId: 'shape:lean', highlightText: 'periods : Tendsto' })
  htmlIframeElements.set('shape:lean', { contentDocument: { body: { innerText: 'periods  :\n Tendsto (reciprocal z o)' } } } as any)
  assert.equal(await checkLeanLinks(editor, async () => 'T_e → ∞ and V[ε] is bounded.'), 0)
  assert.equal(editor.getShape('shape:p').props.color, 'green')
  assert.equal(await checkLeanLinks(editor, async () => 'T_e → ∞ and V[ε] stays finite.'), 1)
  assert.deepEqual([editor.getShape('shape:p').props.color, editor.getShape('shape:l').props.color], ['grey', 'grey'])
  assert.equal(linkOf(editor.getShape('shape:l'))?.lapsed, true)
  editor.updateShape({ id: 'shape:p', type: 'highlight', props: { color: 'green' } })
  assert.deepEqual([editor.getShape('shape:l').props.color, linkOf(editor.getShape('shape:l'))?.lapsed], ['green', false])
  htmlIframeElements.delete('shape:lean')
})
