import type { DraftEnvelope, DraftOutboxStore } from './draftOutbox'

Object.defineProperty(globalThis, 'window', { configurable: true, value: {
  location: { origin: 'https://published.invalid', href: 'https://published.invalid/site/app.html' },
  __tlda_server: 'https://obsolete-override.invalid',
  __TLDA_CONFIG__: {
    name: 'draft-outbox-test', pages: 'files', basePath: '/site/', licenseKey: '',
    publicationUrl: 'https://published.invalid/site/',
    database: { http: 'https://private-database.invalid', ws: 'wss://private-database.invalid' },
    store: { http: 'https://private-store.invalid', ws: 'wss://private-store.invalid' },
  },
} })
const { persistAndDeliverDraft, persistDraftCheckpoint, retryPendingDrafts, retryRecordingDraft } = await import('./draftOutbox')

function equal(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`Expected ${String(expected)}, got ${String(actual)}`)
}

const rows = new Map<string, DraftEnvelope>()
const store: DraftOutboxStore = {
  async put(row) { rows.set(row.key, { ...row }) },
  async list() { return [...rows.values()] },
  async delete(key) { rows.delete(key) },
}
const meta = {
  id: 'lecture', title: 'Lecture', doc: 'course', created: new Date(0).toISOString(),
  duration_ms: 1000, audioMime: 'audio/webm', events: [], baseSnapshot: null,
}

await persistDraftCheckpoint('course', 'pre-exit', { ...meta, id: 'pre-exit' }, new Blob(['completed-timeslice']), store)
equal(rows.size, 1)
const recoveryRequests: string[] = []
const recoveryOptions: RequestInit[] = []
await retryPendingDrafts(store, async (url, init) => { recoveryRequests.push(url); recoveryOptions.push(init); return { ok: true, status: 200 } })
equal(recoveryRequests.length, 2)
equal(recoveryRequests[0], 'https://private-store.invalid/api/projects/course/recording')
equal(recoveryRequests[1], 'https://private-store.invalid/api/projects/course/recording/pre-exit/audio')
equal(recoveryOptions[0].credentials, 'include')
equal(recoveryOptions[1].credentials, 'include')
equal(recoveryOptions[0].method, 'POST')
equal(recoveryOptions[0].body, JSON.stringify({ ...meta, id: 'pre-exit' }))
equal((recoveryOptions[0].headers as Record<string, string>)['Content-Type'], 'application/json')
equal((recoveryOptions[1].headers as Record<string, string>)['Content-Type'], 'audio/webm')
equal(rows.size, 0)

let calls = 0
try {
  await persistAndDeliverDraft('course', 'lecture', meta, new Blob(['audio']), store, async () => {
    calls += 1
    return { ok: calls === 1, status: calls === 1 ? 200 : 503 }
  })
  throw new Error('Expected audio failure')
} catch (error) {
  if (!String(error).includes('audio POST 503')) throw error
}
equal(rows.size, 1)
equal(rows.get('course:lecture')?.metadataAcknowledged, true)

const retryUrls: string[] = []
await retryPendingDrafts(store, async (url) => { retryUrls.push(url); return { ok: true, status: 200 } })
equal(retryUrls.length, 1)
equal(retryUrls[0].endsWith('/audio'), true)
equal(rows.size, 0)

// One undeliverable draft must not take the rest of the outbox down with it.
// A recording the server refuses outright — an oversized one, say — used to
// abort the whole loop, so every draft behind it went unattempted on that load
// and on every load afterwards.
await persistDraftCheckpoint('course', 'refused', { ...meta, id: 'refused' }, new Blob(['big']), store)
await persistDraftCheckpoint('course', 'ordinary', { ...meta, id: 'ordinary' }, new Blob(['small']), store)
equal(rows.size, 2)

const attempted: string[] = []
let raised = ''
try {
  await retryPendingDrafts(store, async (url) => {
    attempted.push(url)
    // The refused draft fails at its very first request, before the queue
    // would otherwise reach the draft sitting behind it.
    if (url.includes('refused')) return { ok: false, status: 413 }
    return { ok: true, status: 200 }
  })
} catch (error) {
  raised = String(error)
}

// The good draft was delivered and cleared...
equal(rows.has('course:ordinary'), false)
equal(attempted.some(url => url.includes('ordinary')), true)
// ...the refused one is kept for a later attempt rather than silently dropped...
equal(rows.has('course:refused'), true)
// ...and the failure is still reported rather than swallowed.
equal(raised.includes('undelivered'), true)

// Control: the refused draft really was refused, so the pass above is not the
// result of a sender that never failed.
equal(attempted.some(url => url.includes('refused')), true)
rows.delete('course:refused')

// A checkpoint that lands after the complete lecture was delivered must not
// follow a rejected metadata overwrite with a shorter audio overwrite.
await persistDraftCheckpoint('course', 'stale', { ...meta, id: 'stale', duration_ms: 500 }, new Blob(['short']), store)
const staleUrls: string[] = []
await retryPendingDrafts(store, async (url) => {
  staleUrls.push(url)
  return { ok: false, status: 409 }
})
equal(staleUrls.length, 1)
equal(staleUrls[0].endsWith('/recording'), true)
equal(rows.has('course:stale'), false)

// Sticky retry must prove this exact take was delivered, rather than treating
// stale cleanup, an empty outbox, or a different take's success as delivery.
await persistDraftCheckpoint('course', 'target', { ...meta, id: 'target' }, new Blob(['target']), store)
await persistDraftCheckpoint('course', 'other', { ...meta, id: 'other' }, new Blob(['other']), store)
const targetedUrls: string[] = []
equal(await retryRecordingDraft('course', 'target', store, async url => {
  targetedUrls.push(url)
  return { ok: true, status: 200 }
}), 'delivered')
equal(targetedUrls.length, 2)
equal(targetedUrls[1].endsWith('/target/audio'), true)
equal(rows.has('course:other'), true)
equal(await retryRecordingDraft('course', 'target', store, async () => {
  throw new Error('An absent take must not send another take')
}), 'missing')
equal(await retryRecordingDraft('course', 'other', store, async () => ({ ok: false, status: 409 })), 'stale')

await persistDraftCheckpoint('course', 'retry-audio', { ...meta, id: 'retry-audio' }, new Blob(['audio']), store)
let targetedCalls = 0
try {
  await retryRecordingDraft('course', 'retry-audio', store, async () => {
    targetedCalls++
    return { ok: targetedCalls === 1, status: targetedCalls === 1 ? 200 : 503 }
  })
  throw new Error('Expected targeted audio failure')
} catch (error) {
  if (!String(error).includes('audio POST 503')) throw error
}
equal(rows.get('course:retry-audio')?.metadataAcknowledged, true)
const audioRetryUrls: string[] = []
equal(await retryRecordingDraft('course', 'retry-audio', store, async url => {
  audioRetryUrls.push(url)
  return { ok: true, status: 200 }
}), 'delivered')
equal(audioRetryUrls.length, 1)
equal(audioRetryUrls[0].endsWith('/retry-audio/audio'), true)

// A non-portable reader keeps its existing same-origin credential behavior.
const { ACTIVE_CONFIG } = await import('../activeConfig')
ACTIVE_CONFIG.publicationUrl = undefined
const ordinaryCredentials: Array<RequestCredentials | undefined> = []
await persistAndDeliverDraft('course', 'ordinary', meta, new Blob(['audio']), store, async (_url, init) => {
  ordinaryCredentials.push(init.credentials)
  return { ok: true, status: 200 }
})
equal(ordinaryCredentials.length, 2)
equal(ordinaryCredentials.every(value => value === 'same-origin'), true)

const inkRequests: string[] = []
await persistAndDeliverDraft('course', 'ink', { ...meta, id: 'ink', duration_ms: 0, audioMime: '' }, new Blob(), store, async url => {
  inkRequests.push(url)
  return { ok: true, status: 200 }
})
equal(inkRequests.length, 1)
equal(inkRequests[0].endsWith('/recording'), true)
equal(rows.size, 0)

// A zero-duration microphone take still needs its audio acknowledgement.
const microphoneRequests: string[] = []
await persistAndDeliverDraft('course', 'microphone', { ...meta, id: 'microphone', duration_ms: 0 }, new Blob(['opus']), store, async url => {
  microphoneRequests.push(url)
  return { ok: true, status: 200 }
})
equal(microphoneRequests.length, 2)
equal(microphoneRequests[1].endsWith('/audio'), true)

console.log('durable draft outbox retry: PASS')
