import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { EditorState } from '@codemirror/state'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'

// A fold is the app changing the editor's layout, not the reader scrolling,
// so the fold marks its own transaction and the Follow scroll handler ignores
// exactly that scroll. Without the mark, a fold made just after a wheel
// enters the open wheel window and moves the deck.
async function capturedFold(op: 'fold' | 'unfold') {
  const mod = (await import('../src/shapes/source-editor-fold')) as typeof import('../src/shapes/source-editor-fold') & {
    foldAppScroll?: { of: (value: boolean) => { type: unknown } }
  }
  const state = EditorState.create({
    doc: '# Section one\n\n## Slide A\n\ntext\n',
    extensions: [markdown({ base: markdownLanguage })],
  })
  let spec: { annotations?: unknown } | null = null
  const view = {
    state,
    scrollDOM: { getBoundingClientRect: () => ({ top: 0, height: 600 }) },
    documentTop: 0,
    lineBlockAt: () => ({ top: 10 }),
    coordsAtPos: () => ({ top: 10, bottom: 32, left: 0, right: 0 }),
    dispatch: (s: typeof spec) => { spec = s },
  }
  if (op === 'fold') mod.foldToDepth(view as never, 1)
  else mod.unfoldToFull(view as never)
  assert.ok(spec, 'the fold dispatches')
  return { mod, marks: [spec.annotations ?? []].flat() as Array<{ type: unknown }> }
}

test('folding marks its transaction as the app’s scroll', async () => {
  const { mod, marks } = await capturedFold('fold')
  assert.ok(marks.length > 0, 'the fold dispatch carries an app-made scroll mark')
  assert.ok(mod.foldAppScroll, 'the fold module exports its scroll mark')
  assert.ok(marks.some(a => a.type === mod.foldAppScroll), 'the mark is the fold’s own')
})

test('unfolding marks its transaction the same way', async () => {
  const { mod, marks } = await capturedFold('unfold')
  assert.ok(marks.length > 0, 'the unfold dispatch carries an app-made scroll mark')
  assert.ok(marks.some(a => a.type === mod.foldAppScroll), 'the mark is the fold’s own')
})

// The handler side lives in the mounted editor, which node cannot run; these
// pin the wiring so its removal fails here, and app-qc-reviewer observes the
// behavior on testing: fold just after a wheel in Follow must not move the
// deck, and the next user scroll must still follow.
test('the Follow scroll handler ignores exactly the marked scroll', () => {
  const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  assert.match(source, /foldAppScroll/, 'the editor observes the fold mark')
  assert.match(source, /foldScrollSeenRef/, 'the scroll handler consumes the mark once')
  assert.match(source, /queuedFoldCount/, 'a queued follow yields to a fold made after it')
})
