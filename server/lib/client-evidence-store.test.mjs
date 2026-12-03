import test from 'node:test'
import assert from 'node:assert/strict'
import * as realFs from 'node:fs/promises'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClientEvidenceStore, clientEvidenceDirFor } from './client-evidence-store.mjs'
import { createClientProfileWindowHandler, clientProfileDirFor } from './client-profile-window-sink.mjs'
import { createClientLogHandler } from './client-log-sink.mjs'

const silent = { log() {} }
const SHA = 'abcdef0123456789abcdef0123456789abcdef01'
const at = minute => new Date(Date.UTC(2026, 10, 11, 1, minute, 0))
const pool = (base, audience) => join(clientEvidenceDirFor(base), audience)
// Real filesystem, with statfs reporting plenty of space unless overridden.
const fsWith = (overrides = {}) => ({ ...realFs, statfs: async () => ({ bavail: 1e12, bsize: 1 }), ...overrides })
const diskBytes = dir => (existsSync(dir) ? readdirSync(dir).reduce((s, f) => s + statSync(join(dir, f)).size, 0) : 0)

function fakeRes() {
  const res = { statusCode: 200, body: null }
  res.status = code => { res.statusCode = code; return res }
  res.json = body => { res.body = body; return res }
  return res
}

function windowBody(tab, minute, frames = 1) {
  return {
    at: at(minute).toISOString(),
    tab,
    trace: {
      resources: ['https://example.test/app.js'],
      frames: Array.from({ length: frames }, (_, i) => ({ name: `f${i}`, resourceId: 0, line: i + 1, column: 1 })),
      stacks: [{ frameId: 0 }],
      samples: [{ timestamp: 0, stackId: 0 }, { timestamp: 10, stackId: 0 }],
    },
  }
}

function gate() {
  let open
  const opened = new Promise(resolve => { open = resolve })
  return { opened, open }
}

test('agent traffic over its budget trims only the agent pool; human files survive', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 3000 }, minFreeBytes: 0, recentWriteMs: 0, fs: fsWith(), log: silent })
    const handler = createClientProfileWindowHandler({ baseDir: base, evidenceStore: store, resolveAudience: async ({ body }) => (body.tab.startsWith('human') ? 'human' : 'agent'), log: silent })
    for (let m = 0; m < 3; m++) await handler({ body: windowBody(`human${m}`, m) }, fakeRes())
    for (let m = 10; m < 40; m++) await handler({ body: windowBody(`agent${m}`, m, 20) }, fakeRes())
    await store.settle()
    assert.equal(readdirSync(pool(base, 'human')).length, 3, 'no human window may be evicted by agent traffic')
    const agents = readdirSync(pool(base, 'agent')).sort()
    assert.ok(agents.length < 30 && agents.at(-1).includes('agent39'))
    const snap = store.snapshot().pools
    assert.equal(snap.agent.bytes, diskBytes(pool(base, 'agent')))
    assert.equal(snap.human.dropped, 0)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('counterfactual: one shared pool would have evicted the human windows', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 3000, agent: 3000 }, minFreeBytes: 0, recentWriteMs: 0, fs: fsWith(), log: silent })
    const handler = createClientProfileWindowHandler({ baseDir: base, evidenceStore: store, resolveAudience: async () => 'human', log: silent })
    for (let m = 0; m < 3; m++) await handler({ body: windowBody(`human${m}`, m) }, fakeRes())
    for (let m = 10; m < 40; m++) await handler({ body: windowBody(`agent${m}`, m, 20) }, fakeRes())
    await store.settle()
    assert.equal(readdirSync(pool(base, 'human')).filter(f => f.includes('-human')).length, 0)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('race 1: a retried window rewrites its file and is counted once', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const store = createClientEvidenceStore({ baseDir: base, minFreeBytes: 0, fs: fsWith(), log: silent })
    const write = () => store.writeProfileWindow({ audience: 'human', at: at(1), tab: 't1', loadedSha: SHA, serialized: 'x'.repeat(700) })
    await Promise.all([write(), write(), write()])
    await store.settle()
    assert.equal(readdirSync(pool(base, 'human')).length, 1)
    assert.equal(store.snapshot().pools.human.bytes, 700, 'three writes of one window are one 700-byte file')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('race 2: an append before the startup scan reaches a segment keeps the segment\'s existing bytes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const dir = pool(base, 'human')
    mkdirSync(dir, { recursive: true })
    const name = `${at(0).toISOString().replace(/[:.]/g, '-').slice(0, 13)}-live-${SHA.slice(0, 9)}.jsonl`
    writeFileSync(join(dir, name), 'y'.repeat(1000))
    const store = createClientEvidenceStore({ baseDir: base, minFreeBytes: 0, fs: fsWith(), log: silent })
    // No start(): the append lands first.
    await store.appendLive({ audience: 'human', at: at(5), loadedSha: SHA, text: 'z'.repeat(10) })
    assert.equal(store.snapshot().pools.human.bytes, 1010)
    store.start()
    await store.settle()
    assert.equal(store.snapshot().pools.human.bytes, 1010, 'the scan does not double-count or lose the pre-existing bytes')
    assert.equal(store.snapshot().pools.human.bytes, diskBytes(dir))
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('race 3: a trim waits for an in-flight append to the oldest file and spares it as recent', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const dir = pool(base, 'agent')
    mkdirSync(dir, { recursive: true })
    const old = `${at(0).toISOString().replace(/[:.]/g, '-').slice(0, 13)}-live-nosha.jsonl`
    writeFileSync(join(dir, old), 'o'.repeat(2000))
    writeFileSync(join(dir, '2026-11-11T09-00-00-000Z-cpu-nosha-t.cpuprofile'), 'n'.repeat(2000))
    let clock = 1_000_000
    const hold = gate()
    const entered = gate()
    const fs = fsWith({
      appendFile: async (file, text) => { entered.open(); await hold.opened; return realFs.appendFile(file, text) },
    })
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 2500 }, minFreeBytes: 0, recentWriteMs: 60_000, fs, now: () => clock, log: silent })
    store.start()
    await store.settle()          // over budget, but the trim already ran: drops the oldest
    assert.equal(existsSync(join(dir, old)), false, 'control: without a write in flight the oldest file is trimmed')
    writeFileSync(join(dir, old), 'o'.repeat(2000))
    const store2 = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 2500 }, minFreeBytes: 0, recentWriteMs: 60_000, fs, now: () => clock, log: silent })
    const appending = store2.appendLive({ audience: 'agent', at: at(0), loadedSha: null, text: 'a'.repeat(10) })
    await entered.opened           // the append holds the old file's lock
    store2.start()                 // scan + trim queued behind it
    clock += 1
    hold.open()
    await appending
    await store2.settle()
    assert.equal(readFileSync(join(dir, old), 'utf8').length, 2010, 'the acknowledged append is not deleted')
    assert.equal(store2.snapshot().pools.agent.bytes, diskBytes(dir), 'accounting matches the disk')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('disk floor: measured on the created root; unknown space and a low floor both refuse with 507', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const seen = []
    const low = createClientEvidenceStore({ baseDir: base, minFreeBytes: 5000, fs: fsWith({ statfs: async dir => { seen.push(existsSync(dir)); return { bavail: 1000, bsize: 1 } } }), log: silent })
    const handler = createClientProfileWindowHandler({ baseDir: base, evidenceStore: low, resolveAudience: async () => 'human', log: silent })
    const res = fakeRes()
    await handler({ body: windowBody('human', 1) }, res)
    assert.deepEqual(seen, [true], 'statfs measures an existing directory')
    assert.equal(res.statusCode, 507)
    assert.match(res.body.error, /1000 bytes free at .*keeps at least 5000 free/)
    const unknown = createClientEvidenceStore({ baseDir: base, minFreeBytes: 0, fs: fsWith({ statfs: async () => { throw new Error('ENOSYS') } }), log: silent })
    const res2 = fakeRes()
    await createClientProfileWindowHandler({ baseDir: base, evidenceStore: unknown, resolveAudience: async () => 'human', log: silent })({ body: windowBody('human', 2) }, res2)
    assert.equal(res2.statusCode, 507)
    assert.match(res2.body.error, /free space .* is unknown .*ENOSYS/)
    assert.equal(unknown.snapshot().pools.human.files, 0)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('unresolved audience goes to the human pool and is counted', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const store = createClientEvidenceStore({ baseDir: base, minFreeBytes: 0, fs: fsWith(), log: silent })
    const res = fakeRes()
    await createClientProfileWindowHandler({ baseDir: base, evidenceStore: store, resolveAudience: async () => { throw new Error('join failed') }, log: silent })({ body: windowBody('oldclient', 1) }, res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.audience, 'human')
    assert.equal(res.body.unresolved, 1)
    assert.equal(store.references().unattributed, 1, 'a window naming no build is reported as unattributed')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('existing legacy windows are left in place when the store takes over', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const legacy = clientProfileDirFor(base)
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'profile-2026-11-10T00-00-00-000Z-old.cpuprofile'), '{}')
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1, agent: 1 }, minFreeBytes: 0, fs: fsWith(), log: silent })
    await createClientProfileWindowHandler({ baseDir: base, evidenceStore: store, resolveAudience: async () => 'human', log: silent })({ body: windowBody('human', 1) }, fakeRes())
    await store.settle()
    assert.deepEqual(readdirSync(legacy), ['profile-2026-11-10T00-00-00-000Z-old.cpuprofile'])
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('log sink: live-perf split by audience and build, unresolved returned; a refused pool write is reported and client.log still gets the batch', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const appended = []
    const store = createClientEvidenceStore({ baseDir: base, minFreeBytes: 0, fs: fsWith(), log: silent })
    const handler = createClientLogHandler({
      clientLogFile: join(base, 'client.log'), append: async text => { appended.push(text) },
      evidenceStore: store, resolveAudience: async ({ entry }) => ({ 'fleet:skip': 'human', 'fleet:qc': 'agent' })[entry.data?.viewer?.id] ?? null, log: silent,
    })
    const batch = { deliveryId: 'd1', entries: [
      { ns: 'live-perf', data: { viewer: { id: 'fleet:skip' }, appShell: { loadedSha: SHA } } },
      { ns: 'live-perf', data: { viewer: { id: 'fleet:qc' } } },
      { ns: 'live-perf', data: {} },
      { ns: 'voice', msg: 'not retained in the pools' },
    ] }
    const ok = fakeRes()
    await handler({ body: batch }, ok)
    assert.equal(ok.statusCode, 200)
    assert.equal(ok.body.unresolved, 1)
    assert.deepEqual(readdirSync(pool(base, 'human')).map(f => f.replace(/^.{13}/, '')).sort(), [`-live-${SHA.slice(0, 9)}.jsonl`, '-live-nosha.jsonl'].sort())
    assert.deepEqual(readdirSync(pool(base, 'agent')).map(f => f.replace(/^.{13}/, '')), ['-live-nosha.jsonl'])
    assert.equal(readFileSync(join(pool(base, 'agent'), readdirSync(pool(base, 'agent'))[0]), 'utf8').trim().split('\n').length, 1)
    assert.equal(appended.length, 1)

    const full = createClientEvidenceStore({ baseDir: base, minFreeBytes: 10, fs: fsWith({ statfs: async () => ({ bavail: 0, bsize: 1 }) }), log: silent })
    const handler2 = createClientLogHandler({
      clientLogFile: join(base, 'client.log'), append: async text => { appended.push(text) },
      evidenceStore: full, resolveAudience: async () => 'human', log: silent,
    })
    // The text log is never blocked by evidence retention: the refused live-perf
    // segment is reported, and the batch's lines are still appended and acknowledged.
    const full_ = fakeRes()
    await handler2({ body: { ...batch, deliveryId: 'd2' } }, full_)
    assert.equal(full_.statusCode, 200)
    assert.equal(full_.body.ok, true)
    assert.equal(appended.length, 2, 'client.log receives the batch even when retention is refused')
    assert.match(appended[1], /not retained in the pools/)
    assert.equal(full_.body.liveRetentionRefused?.[0]?.code, 'CLIENT_EVIDENCE_DISK_FLOOR')
    const retry = fakeRes()
    await handler2({ body: { ...batch, deliveryId: 'd2' } }, retry)
    assert.equal(retry.body?.duplicate, true, 'the delivery was acknowledged, so a retry is not appended twice')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('records sent before identity loads survive confirmed-agent churn', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 3000 }, minFreeBytes: 0, recentWriteMs: 0, fs: fsWith(), log: silent })
    const windows = createClientProfileWindowHandler({ baseDir: base, evidenceStore: store,
      resolveAudience: async ({ body }) => body.tab.startsWith('agent') ? 'agent' : null, log: silent })
    const early = fakeRes()
    await windows({ body: windowBody('before-identity', 0) }, early)
    assert.equal(early.statusCode, 200)
    const logs = createClientLogHandler({ clientLogFile: join(base, 'client.log'), append: async () => {},
      evidenceStore: store, resolveAudience: async () => null, log: silent })
    const logged = fakeRes()
    await logs({ body: { ns: 'live-perf', data: { tabId: 'before-identity', viewer: { id: null } } } }, logged)
    assert.equal(logged.statusCode, 200)
    // Churn the real agent pool enough to evict its own oldest windows.
    for (let m = 10; m < 40; m++) await windows({ body: windowBody(`agent${m}`, m, 20) }, fakeRes())
    await store.settle()
    assert.ok(store.snapshot().pools.agent.dropped > 0, 'control: agent eviction actually ran')
    const humanFiles = readdirSync(pool(base, 'human'))
    assert.ok(humanFiles.some(f => f.endsWith('-before-identity.cpuprofile')), 'the unidentified CPU window survives')
    const liveFile = humanFiles.find(f => f.includes('-live-'))
    assert.ok(liveFile, 'the unidentified live sample is in the human pool')
    assert.match(readFileSync(join(pool(base, 'human'), liveFile), 'utf8'), /before-identity/)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('triggered profiles are retained per audience and build', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const store = createClientEvidenceStore({ baseDir: base, minFreeBytes: 0, fs: fsWith(), log: silent })
    await store.appendTriggeredProfile({ audience: 'human', at: at(3), loadedSha: SHA, text: '{"kind":"longtask-profile"}\n' })
    assert.deepEqual(readdirSync(pool(base, 'human')).map(f => f.slice(13)), [`-trig-${SHA.slice(0, 9)}.jsonl`])
    assert.deepEqual([...store.references().shortShas], [SHA.slice(0, 9)])
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('startup scan derives totals from files already on disk and trims them oldest-first', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const dir = pool(base, 'agent')
    mkdirSync(dir, { recursive: true })
    for (let m = 0; m < 10; m++) writeFileSync(join(dir, `${at(m).toISOString().replace(/[:.]/g, '-')}-cpu-nosha-a${m}.cpuprofile`), 'x'.repeat(1000))
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 4500 }, minFreeBytes: 0, fs: fsWith(), log: silent })
    store.start()
    await store.settle()
    const left = readdirSync(dir).sort()
    assert.equal(left.length, 4)
    assert.ok(left[0].includes('-a6'))
    assert.equal(store.snapshot().pools.agent.bytes, diskBytes(dir))
  } finally { rmSync(base, { recursive: true, force: true }) }
})


// Raw windows are summarized into a daily digest and then pruned first: a
// raw-profile budget, oldest first, never a day without its digest; and at the
// disk floor a window write frees summarized raw windows before it is refused.
const writeDigest = (base, audience, day) => {
  const dir = join(clientEvidenceDirFor(base), 'digests', audience)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${day}.json`), '{}')
}
const rawWindow = (dir, day, i, bytes) => {
  mkdirSync(dir, { recursive: true })
  const name = `${day}T0${i}-00-00-000Z-cpu-nosha-t.cpuprofile`
  writeFileSync(join(dir, name), 'x'.repeat(bytes))
  return name
}

test('raw windows over their budget are pruned oldest first, only from days already summarized', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const dir = pool(base, 'human')
    const oldSummarized = [0, 1, 2].map(i => rawWindow(dir, '2026-11-29', i, 1000))
    const unsummarized = [0, 1, 2].map(i => rawWindow(dir, '2026-11-30', i, 1000))
    writeFileSync(join(dir, '2026-11-29T00-live-nosha.jsonl'), 'l'.repeat(500))
    writeDigest(base, 'human', '2026-11-29')
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 1e9 }, rawProfileBudgetBytes: 2500, minFreeBytes: 0, recentWriteMs: 0, fs: fsWith(), log: silent })
    store.start()
    await store.settle()
    const left = readdirSync(dir)
    assert.deepEqual(oldSummarized.filter(n => left.includes(n)), [], 'every summarized window went before any unsummarized one')
    assert.deepEqual(unsummarized.filter(n => left.includes(n)), unsummarized, 'a day without its digest is never pruned')
    assert.ok(left.includes('2026-11-29T00-live-nosha.jsonl'), 'text evidence is not a raw window')
    assert.equal(store.snapshot().pools.human.rawDropped, 3)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('at the disk floor a window write frees summarized raw windows first; with none summarized it is refused', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const dir = pool(base, 'human')
    const olds = [0, 1, 2, 3].map(i => rawWindow(dir, '2026-11-29', i, 1000))
    let freeBytes = 100
    const fs = fsWith({
      statfs: async () => ({ bavail: freeBytes, bsize: 1 }),
      rm: async (path, opts) => { freeBytes += statSync(path).size; return realFs.rm(path, opts) },
    })
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 1e9 }, rawProfileBudgetBytes: 4000, minFreeBytes: 1500, recentWriteMs: 0, fs, log: silent })
    const handler = createClientProfileWindowHandler({ baseDir: base, evidenceStore: store, resolveAudience: async () => 'human', log: silent })
    const refused = fakeRes()
    await handler({ body: windowBody('human', 1) }, refused)
    assert.equal(refused.statusCode, 507, 'nothing summarized: nothing may be pruned to make room')
    writeDigest(base, 'human', '2026-11-29')
    const ok = fakeRes()
    await handler({ body: windowBody('human', 2) }, ok)
    assert.equal(ok.statusCode, 200, `the write succeeds after summarized windows made room: ${JSON.stringify(ok.body)}`)
    assert.ok(olds.some(n => !existsSync(join(dir, n))), 'summarized raw windows were pruned')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('under disk floor, appendLive reclaims summarized raw windows down to 0 even when below raw budget, and trimNow reclaims immediately after digest', async () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const dir = pool(base, 'human')
    const olds = [0, 1].map(i => rawWindow(dir, '2026-11-29', i, 1000))
    writeDigest(base, 'human', '2026-11-29')
    let freeBytes = 500
    const fs = fsWith({
      statfs: async () => ({ bavail: freeBytes, bsize: 1 }),
      rm: async (path, opts) => { freeBytes += statSync(path).size; return realFs.rm(path, opts) },
    })
    // Raw bytes (2000) is BELOW rawProfileBudgetBytes (10000), yet disk is under floor (500 < 2000).
    // Reclaiming summarized raw windows down to 0 frees 2000 bytes so appendLive succeeds.
    const store = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 1e9 }, rawProfileBudgetBytes: 10000, minFreeBytes: 2000, recentWriteMs: 0, fs, log: silent })
    const res = await store.appendLive({ audience: 'human', at: at(5), loadedSha: SHA, text: '{"kind":"pan"}\n' })
    assert.ok(res.file.endsWith('.jsonl'))
    assert.deepEqual(olds.filter(n => existsSync(join(dir, n))), [], 'all summarized raw windows reclaimed under disk pressure')

    // trimNow immediately reclaims newly summarized days over rawProfileBudgetBytes
    const more = [0, 1, 2].map(i => rawWindow(dir, '2026-11-30', i, 5000))
    const store2 = createClientEvidenceStore({ baseDir: base, budgets: { human: 1e9, agent: 1e9 }, rawProfileBudgetBytes: 6000, minFreeBytes: 0, recentWriteMs: 0, fs: fsWith(), log: silent })
    store2.start()
    await store2.settle()
    assert.equal(more.filter(n => existsSync(join(dir, n))).length, 3, 'unsummarized windows stay before digest')
    writeDigest(base, 'human', '2026-11-30')
    await store2.trimNow('human')
    assert.equal(more.filter(n => existsSync(join(dir, n))).length, 1, 'trimNow immediately drops oldest summarized windows down to budget')
  } finally { rmSync(base, { recursive: true, force: true }) }
})
