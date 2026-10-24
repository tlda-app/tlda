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
const micTracks: any[] = []
nav.mediaDevices = { getUserMedia: async () => {
  const micTrack = Object.assign(new EventTarget(), { kind: 'audio', readyState: 'live',
    stop() { this.readyState = 'ended' },
    end() { this.readyState = 'ended'; this.dispatchEvent(new Event('ended')) },
  })
  micTracks.push(micTrack)
  return { getTracks: () => [micTrack], getAudioTracks: () => [micTrack] }
} }
const mediaRecorders: any[] = []
Object.defineProperty(globalThis, 'MediaRecorder', {
  configurable: true,
  value: class {
    static isTypeSupported() { return true }
    mimeType = 'audio/webm'; state = 'inactive'
    ondataavailable: ((e: { data: any }) => void) | null = null
    onstop: (() => void) | null = null
    stopCalls = 0
    constructor() { mediaRecorders.push(this) }
    start() { this.state = 'recording' }
    requestData() {}
    stop() { this.stopCalls++; if (this.state === 'inactive') return; this.state = 'inactive'; this.onstop?.() }
    automaticStop() { this.state = 'inactive'; this.onstop?.() }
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

// Automatic completion may precede the owner's Wrap. Its native stop event has
// already fired; a second stop on an inactive recorder emits no new event.
let interruption: any = null
const interruptedToken = await recorder.startRecording(null, 'course', {
  alongside: true, onInterrupted: result => { interruption = result },
})
assert.ok(interruptedToken)
const expectedId = recorder.recordingIdFor(interruptedToken)
const nativeRecorder = mediaRecorders.at(-1)
nativeRecorder.automaticStop()
micTracks.at(-1).end()
assert.equal(interruption.token, interruptedToken)
assert.equal(interruption.recordingId, expectedId)
assert.equal(interruption.completion, recorder.stopRecording(interruptedToken), 'owner awaits the existing finalization')
assert.equal(await interruption.completion, expectedId)
assert.equal(nativeRecorder.stopCalls, 0, 'no second stop event is requested')
assert.equal(posted.filter(p => p.id === expectedId).length, 1, 'one metadata delivery')
assert.equal(await interruption.completion, expectedId, 'owner retains the result after capture cleanup')

// A microphone warning must not replace the more specific failed delivery.
const originalFetch = globalThis.fetch
globalThis.fetch = (async (url: string) => ({ ok: !url.endsWith('/audio'), status: url.endsWith('/audio') ? 503 : 200 })) as any
let failedInterruption: any = null
const failedToken = await recorder.startRecording(null, 'course', {
  alongside: true, onInterrupted: result => { failedInterruption = result },
})
assert.ok(failedToken)
mediaRecorders.at(-1).automaticStop()
micTracks.at(-1).end()
assert.equal(await failedInterruption.completion, null)
assert.match(recorder.getRecorderState(failedToken).error ?? '', /audio POST 503/)
globalThis.fetch = originalFetch

// Ink-first marking never asks for media. A microphone warning during Wrap
// must not be mistaken for an acknowledged save failure that permits retry.
Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'https:' } })
const sticky = await import('../src/sticky/stickySession')
const mediaBeforeInk = mediaRecorders.length
await sticky.startSticky('course', { record: false, inMine: true,
  marks: { assignmentId: 'hw', studentId: 'student', problemId: 'ans-exr-a', studentName: 'Student' } })
assert.equal(sticky.getStickySession().status, 'writing')
assert.equal(mediaRecorders.length, mediaBeforeInk)
const saving = sticky.saveSticky()
const attempt = sticky.getStickySession().saveAttempt
sticky.setStickySession({ error: 'The microphone ended; saving the captured work.' })
const blocked = await Promise.race([sticky.saveSticky(), new Promise(resolve => setTimeout(() => resolve('pending'), 25))])
assert.equal(blocked, false, 'an interruption warning cannot start a second save')
assert.equal(sticky.getStickySession().saveAttempt, attempt)
sticky.stickySaveFailed('Metadata POST 503')
assert.equal(await saving, false, 'failure does not authorize navigation')
const retry = sticky.saveSticky()
assert.equal(sticky.getStickySession().saveFailed, false)
assert.equal(sticky.getStickySession().saveAttempt, attempt + 1)
sticky.endStickySession(null, true)
assert.equal(await retry, true, 'only confirmed placement releases the waiting switch')
// Explicit Record upgrades the existing unrecorded session, without replacing
// its seed or asking for media before the user action.
const explicitSeed: any[] = []
await sticky.startSticky('course', { record: false, seed: explicitSeed, inMine: true,
  marks: { assignmentId: 'hw', studentId: 'student', problemId: 'ans-exr-a', studentName: 'Student' } })
const beforeExplicit = mediaRecorders.length
assert.equal(sticky.getStickySession().status, 'writing')
await sticky.recordSticky()
assert.equal(mediaRecorders.length, beforeExplicit + 1)
assert.equal(sticky.getStickySession().status, 'recording')
assert.equal(sticky.getStickySession().seed, explicitSeed)
assert.ok(sticky.getStickySession().token)
sticky.discardSticky()
console.log('nested sticky recorder: PASS')
process.exit(0)
