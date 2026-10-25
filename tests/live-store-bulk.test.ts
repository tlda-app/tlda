import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveStore } from '../shared/live-store'

// Inside a bulk the store rebuilds its record list and each affected view once,
// when the bulk ends, instead of once per write. That must not change what the
// store holds, what its views hold, or what a reader sees in the middle of a
// bulk (several callers upsert and then iterate all() in the same bulk).

type R = { id: string, n: number, live: boolean }

function rng(seed: number) {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

function ops(seed: number, count: number) {
  const r = rng(seed)
  const out: Array<{ kind: 'upsert', rec: R } | { kind: 'remove', id: string }> = []
  for (let i = 0; i < count; i += 1) {
    const id = `r${Math.floor(r() * 60)}`
    if (r() < 0.25) out.push({ kind: 'remove', id })
    else out.push({ kind: 'upsert', rec: { id, n: Math.floor(r() * 1000), live: r() < 0.6 } })
  }
  return out
}

function build(seed: number) {
  const initial: R[] = Array.from({ length: 40 }, (_, i) => ({ id: `r${i}`, n: (i * 37) % 100, live: i % 3 !== 0 }))
  const store = createLiveStore<R>({ initial })
  const sorted = store.view(rec => rec.live, { key: 'live-by-n', compare: (a, b) => a.n - b.n || a.id.localeCompare(b.id) })
  const unsorted = store.view(rec => rec.n % 2 === 0, { key: 'even' })
  const index = store.index('live', rec => rec.live)
  let viewNotifications = 0
  sorted.subscribe(() => { viewNotifications += 1 })
  return { store, sorted, unsorted, index, notified: () => viewNotifications, seed }
}

function snapshot(s: ReturnType<typeof build>) {
  return {
    all: s.store.all().map(r => `${r.id}:${r.n}:${r.live}`),
    sorted: s.sorted.get().map(r => r.id),
    unsorted: s.unsorted.get().map(r => r.id),
    live: s.index.get(true).map(r => r.id).sort(),
  }
}

test('a bulk leaves the store, its views and its index exactly as per-record writes do', () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const sequence = ops(seed, 200)
    const single = build(seed)
    for (const op of sequence) op.kind === 'upsert' ? single.store.upsert(op.rec) : single.store.remove(op.id)
    const bulk = build(seed)
    bulk.store.bulk(s => { for (const op of sequence) op.kind === 'upsert' ? s.upsert(op.rec) : s.remove(op.id) })
    assert.deepEqual(snapshot(bulk), snapshot(single), `seed ${seed}`)
    assert.equal(bulk.notified(), 1, 'a view is told once per bulk')
  }
})

test('reads in the middle of a bulk see the writes made so far', () => {
  const s = build(7)
  s.store.bulk(store => {
    store.upsert({ id: 'new', n: 5, live: true })
    store.remove('r1')
    store.upsert({ id: 'r2', n: 999, live: true })
    const ids = store.all().map(r => r.id)
    assert.ok(ids.includes('new'))
    assert.ok(!ids.includes('r1'))
    assert.equal(store.all().find(r => r.id === 'r2')!.n, 999)
    assert.equal(ids[ids.length - 1], 'new', 'an added record is last, as in the per-record list')
    assert.ok(s.sorted.get().some(r => r.id === 'new'))
    assert.equal(s.sorted.get().at(-1)!.id, 'r2', 'a view read mid-bulk is already sorted')
    // The pattern several callers use: upsert, then sweep all() for removals.
    for (const rec of store.all()) if (rec.id.startsWith('r3')) store.remove(rec.id)
  })
  assert.ok(!s.store.all().some(r => r.id.startsWith('r3')))
  assert.ok(s.store.all().some(r => r.id === 'new'))
})

test('a view created inside a bulk starts from the current records', () => {
  const s = build(9)
  s.store.bulk(store => {
    store.upsert({ id: 'late', n: 1, live: true })
    const v = store.view(rec => rec.id === 'late')
    assert.deepEqual(v.get().map(r => r.id), ['late'])
  })
})
