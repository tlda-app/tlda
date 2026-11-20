import test from 'node:test'
import assert from 'node:assert/strict'
import { ScribbleManager } from '../node_modules/@tldraw/editor/src/lib/editor/managers/ScribbleManager/ScribbleManager'
import { cursorLaserPoints, type CursorLaserStroke } from '../src/shapes/source-cursor-laser'

function manager() {
  let state: any = { scribbles: [] }, writes = 0
  const editor: any = {
    options: { laserFadeoutMs: 900 },
    timers: { setTimeout: () => 0 },
    getInstanceState: () => state,
    updateInstanceState: (update: any) => { state = { ...state, ...update }; writes++ },
    run: (run: () => void) => run(),
  }
  return { scribbles: new ScribbleManager(editor), read: () => state.scribbles, writes: () => writes }
}

test('static cursor outlines retain the native manager geometry with one canvas publication', () => {
  const strokes: CursorLaserStroke[] = [
    { x1: 10, y1: 20, x2: 80, y2: 20, start: true },
    { x1: 80, y1: 20, x2: 80, y2: 50 },
    { x1: 80, y1: 50, x2: 10, y2: 50 },
    { x1: 10, y1: 50, x2: 10, y2: 20 },
    { x1: 0, y1: 0, x2: 0.2, y2: 0, start: true },
  ]
  const before = manager(), after = manager()
  const options = { selfConsume: false, fadeMode: 'grouped' as const, fadeEasing: 'ease-in' as const, fadeDurationMs: 900 }
  const oldSession = before.scribbles.startSession(options)
  let item: ReturnType<ScribbleManager['addScribbleToSession']> | undefined
  for (const stroke of strokes) {
    if (!item || stroke.start) {
      if (item) before.scribbles.complete(item.id)
      item = before.scribbles.addScribbleToSession(oldSession, { color: 'laser', size: 6, opacity: .85, taper: false })
    }
    for (let i = 0; i < 5; i++) {
      const t = i / 4
      before.scribbles.addPointToSession(oldSession, item.id,
        stroke.x1 + (stroke.x2 - stroke.x1) * t,
        stroke.y1 + (stroke.y2 - stroke.y1) * t + Math.sin(t * Math.PI) * 1.5, .5)
      before.scribbles.tick(16)
    }
  }
  before.scribbles.complete(item!.id)
  const newSession = after.scribbles.startSession(options)
  for (const points of cursorLaserPoints(strokes)) {
    const next = after.scribbles.addScribbleToSession(newSession, { color: 'laser', size: 6, opacity: .85, taper: false, points })
    after.scribbles.complete(next.id)
  }
  after.scribbles.tick(16)
  const geometry = (rows: any[]) => rows.map(({ points, color, size, opacity, taper }) => ({ points, color, size, opacity, taper }))
  assert.deepEqual(geometry(after.read()), geometry(before.read()))
  assert.equal(after.writes(), 1)
  assert.equal(before.writes(), 25)
  before.scribbles.stopSession(oldSession); after.scribbles.stopSession(newSession)
  for (const elapsed of [16, 150, 300, 450]) {
    before.scribbles.tick(elapsed); after.scribbles.tick(elapsed)
    assert.deepEqual(geometry(after.read()), geometry(before.read()), 'grouped fading stays identical')
  }
  assert.equal(after.read().length, 0)
})
