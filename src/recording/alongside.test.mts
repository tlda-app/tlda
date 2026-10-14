/**
 * A sticky records alongside the lecture, and neither hears the other's ink.
 *
 * One recording at a time used to be the rule, so a sticky asked for during a
 * recorded class was refused. Now a sticky starts a recording of its own beside
 * the lecture: its own microphone tap, clock and upload, capturing the layer it
 * is written in and nothing else. The lecture is everyone's; a sticky in
 * someone's own layer is theirs, so ink must not cross in either direction.
 *
 * Drives the real recorder: the lecture through the app session, the sticky
 * through `startRecording(..., { alongside: true })`, each on its own store.
 */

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
const micTracks: Array<EventTarget & { kind: string; stop(): void }> = []
nav.mediaDevices = { getUserMedia: async () => {
  const track = Object.assign(new EventTarget(), { kind: 'audio', stop() {} })
  micTracks.push(track)
  return { getTracks: () => [track], getAudioTracks: () => [track] }
} }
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

function ok(cond: boolean, what: string) { if (!cond) throw new Error(`FAILED: ${what}`) }
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
/** Past one frame: store.listen delivers through throttleToNextFrame. */
const settle = () => wait(25)

const td = await import('tldraw')
const { TLINSTANCE_ID } = await import('@tldraw/tlschema')
const DrawUtil: any = td.defaultShapeUtils.find((u: any) => u.type === 'draw')

/** One document, three chapters — a TLDraw page each, as createShapes.ts builds them. */
function makeMultipageDocument(name: string) {
  const store = td.createTLStore({ shapeUtils: td.defaultShapeUtils })
  ;(store as unknown as { ensureStoreIsUsable(): void }).ensureStoreIsUsable()
  const first = store.query.records('page').get()[0].id
  const pageIds = [first]
  for (const n of ['Homework 5', 'Homework 6']) {
    const id = `page:${n.replace(/\s+/g, '-')}` as typeof first
    store.put([{ id, typeName: 'page', name: n, index: `a${pageIds.length + 1}`, meta: {} } as any])
    pageIds.push(id)
  }
  const editor = {
    store,
    getCamera: () => ({ x: 0, y: 0, z: 1 }),
    getCurrentPageId: () => (store.get(TLINSTANCE_ID) as any).currentPageId,
  } as any
  return {
    name, store, editor, pageIds,
    /** Turn to a chapter, the way setCurrentPage does: currentPageId on `instance`. */
    turnTo(pageId: string) {
      const instance = store.get(TLINSTANCE_ID) as any
      store.put([{ ...instance, currentPageId: pageId }])
    },
    annotate(tag: string) {
      const id = td.createShapeId(`${name}-${tag}`)
      store.put([{
        id, typeName: 'shape', type: 'draw', parentId: (store.get(TLINSTANCE_ID) as any).currentPageId,
        index: 'a1', x: 10, y: 10, rotation: 0, isLocked: false, opacity: 1, meta: {},
        props: DrawUtil.prototype.getDefaultProps.call(null),
      } as any])
      return String(id)
    },
  }
}

const recorder = await import('./recorder')

const lectureDoc = makeMultipageDocument('lecture')
const mine = makeMultipageDocument('mine')

recorder.openAppRecordingSession('course')
await settle()
recorder.attachAppRecordingEditor(lectureDoc.editor)
await settle()
ok(recorder.getRecorderState().status === 'recording', 'the lecture is recording')

// The control: without `alongside`, a second recording is still refused.
ok(await recorder.startRecording(null, 'course') === null, 'a second main recording is refused while the lecture runs')

const earlierInk = mine.annotate('before')
await settle()

const sticky = await recorder.startRecording(null, 'course', { userInitiated: true, alongside: true })
ok(!!sticky, 'a sticky starts alongside the running lecture')
ok(recorder.getRecorderState(sticky).status === 'recording', 'the sticky has its own recording state')
recorder.switchRecordingEditor(sticky!, mine.editor, { baseShapes: shape => shape.id !== earlierInk })
await settle()

const lectureInk = lectureDoc.annotate('lecture')
const stickyInk = mine.annotate('sticky')
await settle()

// Pausing the sticky is the sticky's: the lecture stays on the record.
recorder.pauseRecording(sticky)
ok(recorder.getRecorderState(sticky).paused, 'the sticky paused')
ok(!recorder.getRecorderState().paused, 'the lecture did not pause with it')
recorder.resumeRecording(sticky)

const stickyId = await recorder.stopRecording(sticky!)
ok(!!stickyId, 'the sticky saved')
ok(recorder.getRecorderState().status === 'recording', 'the lecture is still recording after the sticky stopped')

for (const cb of windowListeners.get('pagehide') ?? []) cb()
await settle(); await settle()

const stickyMeta = posted.find(m => m.id === stickyId)
const lectureMeta = posted.find(m => m.id !== stickyId && m.events)
ok(!!stickyMeta && !!lectureMeta, `both recordings were delivered (got ${posted.map(m => m.id).join(', ')})`)
const holds = (meta: any, id: string) => meta.events.some((e: any) =>
  (e.kind === 'stroke' && e.put.some((r: any) => r.id === id))
  || (e.kind === 'base' && Object.keys(e.snapshot.document.store).includes(id)))

ok(holds(stickyMeta, stickyInk), 'the sticky holds the ink written in it')
ok(!holds(stickyMeta, lectureInk), 'the sticky does not hold the lecture\'s ink')
ok(!holds(lectureMeta, stickyInk), 'the lecture does not hold the sticky\'s ink')
ok(holds(lectureMeta, lectureInk), 'the lecture holds its own ink')
ok(!holds(stickyMeta, earlierInk), 'ink on the layer before the sticky started is not in it')

// Losing the microphone while a sticky is paused saves its take and publishes
// one stable error snapshot. A new object on every read makes OpenSticky's
// useSyncExternalStore loop until React replaces the app with its error screen.
const interrupted = await recorder.startRecording(null, 'course', { userInitiated: true, alongside: true })
ok(!!interrupted, 'the interrupted sticky starts')
recorder.pauseRecording(interrupted)
ok(recorder.getRecorderState(interrupted).paused, 'the interrupted sticky is paused')
const deliveredBeforeLoss = posted.length
micTracks.at(-1)!.dispatchEvent(new Event('ended'))
for (let n = 0; n < 40 && !recorder.getRecorderState(interrupted).error; n++) await settle()
const ended = recorder.getRecorderState(interrupted)
ok(ended.status === 'idle', 'microphone loss ends the capture')
ok(ended.error === 'Recording stopped — the microphone became unavailable', 'the terminal state retains the capture-loss reason')
ok(posted.length > deliveredBeforeLoss, 'the interrupted take is delivered before its terminal error')
ok(recorder.getRecorderState(interrupted) === ended, 'unchanged terminal recorder snapshots keep their identity')
ok(recorder.getRecorderState('unknown-capture') === recorder.getRecorderState('unknown-capture'), 'unknown captures keep the stable idle snapshot')

console.log('recording alongside: PASS')
;(globalThis as any).process.exit(0)
