import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { warmSnapshotEmbeds } from '../src/sticky/warmExport'

// The one-time page embed must finish before the first tile is rendered, so it never runs under
// that tile's export deadline: on a busy host it takes longer than the whole per-tile budget.
test('every snapshot is embedded, in order, with strict export options', async () => {
  const events: string[] = []
  const shapes = [{ id: 'a', type: 'html-snapshot' }, { id: 'b', type: 'draw' }, { id: 'c', type: 'html-snapshot' }]
  const editor = {
    getShapeUtil: (shape: { type: string }) => shape.type === 'html-snapshot'
      ? { warmExport: async (s: { id: string }, options: { strict: boolean }) => {
          events.push(`start ${s.id} strict=${options.strict}`)
          await new Promise(resolve => setTimeout(resolve, 10))
          events.push(`done ${s.id}`)
        } }
      : {},
  }
  await warmSnapshotEmbeds(editor as never, shapes)
  assert.deepEqual(events, ['start a strict=true', 'done a', 'start c strict=true', 'done c'])
})

test('a cancelled export stops warming', async () => {
  const controller = new AbortController()
  const warmed: string[] = []
  const editor = { getShapeUtil: () => ({ warmExport: async (s: { id: string }) => { warmed.push(s.id); controller.abort() } }) }
  await assert.rejects(warmSnapshotEmbeds(editor as never, [{ id: 'a' }, { id: 'b' }], controller.signal))
  assert.deepEqual(warmed, ['a'])
})

// `markedPdf` pulls in the whole editor, which cannot load under node, so its order is read
// from the source: the warm step has to come before the tile loop's first `toImage`.
test('appendMarkedPages warms the snapshots before it renders a tile', () => {
  const source = readFileSync(new URL('../src/sticky/markedPdf.ts', import.meta.url), 'utf8')
  const warm = source.indexOf('warmSnapshotEmbeds(editor')
  const tile = source.indexOf('editor.toImage(')
  assert.ok(warm >= 0, 'markedPdf must call warmSnapshotEmbeds')
  assert.ok(tile >= 0 && warm < tile, 'the warm step must precede the first toImage')
})
