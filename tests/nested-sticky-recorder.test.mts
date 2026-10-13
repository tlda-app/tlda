/** Synthetic media and real recorder/store: played material stays on its own layer. */
import assert from 'node:assert/strict'
const nav = { userAgent: 'node', platform: 'node', maxTouchPoints: 0 } as any
const raf = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0) as unknown as number
const storage = { getItem() { return null }, setItem() {}, removeItem() {} }
const windowListeners = new Map<string, Set<() => void>>()
Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: raf })
Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: (h: any) => clearTimeout(h) })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: nav })
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    navigator: nav, localStorage: storage, sessionStorage: storage, devicePixelRatio: 2,
    location: { origin: 'https://classroom.test', search: '' },
    requestAnimationFrame: raf,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener(t: string, cb: () => void) { const s = windowListeners.get(t) ?? new Set(); s.add(cb); windowListeners.set(t, s) },
    removeEventListener(t: string, cb: () => void) { windowListeners.get(t)?.delete(cb) },
    __TLDA_CONFIG__: {
      name: 'test',
      database: { http: 'https://classroom.test', ws: 'wss://classroom.test' },
      store: { http: 'https://classroom.test', ws: 'wss://classroom.test' },
      licenseKey: '',
    },
  },
})
// A real MediaStream has getAudioTracks, and a real track has addEventListener —
// the recorder uses both to notice the microphone going away.
const micTrack = { kind: 'audio', stop() {}, addEventListener() {}, removeEventListener() {} }
nav.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] }) }
Object.defineProperty(globalThis, 'MediaRecorder', {
  configurable: true,
  value: class {
    static isTypeSupported() { return true }
    mimeType = 'audio/webm'; state = 'inactive'
    ondataavailable: ((e: { data: any }) => void) | null = null
    onstop: (() => void) | null = null
    start() { this.state = 'recording' }
    requestData() {}
    stop() { this.state = 'inactive'; this.onstop?.() }
    pause() {} ; resume() {}
  },
})
Object.defineProperty(globalThis, 'Blob', {
  configurable: true,
  value: class { size = 1; type: string; constructor(_p: any[], o: any = {}) { this.type = o.type ?? '' } },
})
const posted: any[] = []
Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  value: async (_u: string, init: any) => {
    if (typeof init?.body === 'string') posted.push(JSON.parse(init.body))
    return { ok: true, status: 200 }
  },
})


const td = await import('tldraw')
const { avStickyProps } = await import('../shared/shapes/av-sticky-schema.mjs')
class StickyUtil extends td.BaseBoxShapeUtil<any> {
  static type = 'av-sticky'
  static props = avStickyProps
}
const recorder = await import('../src/recording/recorder')
function layer() {
  const store = td.createTLStore({ shapeUtils: [...td.defaultShapeUtils, StickyUtil] })
  ;(store as any).ensureStoreIsUsable()
  const page = store.query.records('page').get()[0].id
  const shape: any = {
    id: td.createShapeId(), typeName: 'shape', type: 'av-sticky', parentId: page,
    x: 50, y: 60, rotation: 0, isLocked: false, opacity: 1, index: 'a1', meta: {},
    props: { w: 180, h: 112, doc: 'course', recordingId: 'rec-inner', originX: 0, originY: 0 },
  }
  store.put([shape])
  const editor: any = { store, getShape: (id: any) => store.get(id),
    getShapePageBounds: () => ({ x: 50, y: 60, w: 180, h: 112 }),
    getCamera: () => ({ x: 0, y: 0, z: 1 }), getCurrentPageId: () => page }
  return { editor, store, shape }
}
const mine = layer(), other = layer()
const source = JSON.stringify(mine.store.get(mine.shape.id))
const token = await recorder.startRecording(null, 'course', { alongside: true })
const second = await recorder.startRecording(null, 'course', { alongside: true })
assert.ok(token && second)
recorder.switchRecordingEditor(second, other.editor, { baseShapes: () => false })
// A playing child is sampled when the recorder attaches, as the UI subscriber does.
const unsubscribe = recorder.subscribeRecorder(() => recorder.noteStickyPlayback(mine.editor, mine.shape.id, 300, true, false))
recorder.switchRecordingEditor(token, mine.editor, { baseShapes: () => false })
unsubscribe()
recorder.noteStickyPlayback(mine.editor, mine.shape.id, 301, true, false, true) // frame sample is throttled
recorder.noteStickyPlayback(mine.editor, mine.shape.id, 500, false, false)
recorder.pauseRecording(token)
recorder.noteStickyPlayback(mine.editor, mine.shape.id, 9999, true, false)
recorder.resumeRecording(token)
recorder.noteStickyPlayback(mine.editor, mine.shape.id, 100, true, false)
assert.deepEqual(recorder.recordedPlaybackBounds(token), { x: 50, y: 60, w: 180, h: 112 })
assert.equal(recorder.recordedPlaybackBounds(second), null)
const firstId = await recorder.stopRecording(token)
const secondId = await recorder.stopRecording(second)
const meta = posted.find(p => p.id === firstId)
const secondMeta = posted.find(p => p.id === secondId)
const transports = meta.events.filter((e: any) => e.kind === 'sticky-playback')
assert.deepEqual(transports.map((e: any) => [e.timeMs, e.playing]), [[300, true], [500, false], [100, true]])
const snapshots = meta.events.filter((e: any) => e.kind === 'stroke').flatMap((e: any) => e.put)
assert.equal(snapshots.filter((s: any) => s.id === mine.shape.id).length, 1)
assert.equal(JSON.stringify(mine.store.get(mine.shape.id)), source, 'source material remains unchanged')
assert.equal(secondMeta.events.some((e: any) => e.kind === 'sticky-playback'), false, 'private activity stays out of the other layer')
assert.ok(transports.every((e: any) => e.t >= 0 && e.t <= meta.duration_ms))
console.log('nested sticky recorder: PASS')
process.exit(0)
