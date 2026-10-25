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
    live: s.index.get(true).map(r => r.id),
    notLive: s.index.get(false).map(r => r.id),
    keys: [...s.index.keys()].map(String).sort(),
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

test('equal sort keys keep store insertion order, per write and in a bulk alike', () => {
  const make = () => {
    const store = createLiveStore<R>({ initial: [{ id: 'a', n: 1, live: true }, { id: 'b', n: 1, live: true }, { id: 'c', n: 2, live: true }] })
    const view = store.view(() => true, { compare: (x, y) => x.n - y.n })
    return { store, view }
  }
  const single = make()
  single.store.upsert({ id: 'a', n: 1, live: false })      // key unchanged: stays ahead of b
  assert.deepEqual(single.view.get().map(r => r.id), ['a', 'b', 'c'])
  single.store.upsert({ id: 'c', n: 1, live: true })       // joins the tie: c was inserted last
  assert.deepEqual(single.view.get().map(r => r.id), ['a', 'b', 'c'])
  single.store.remove('a')
  single.store.upsert({ id: 'a', n: 1, live: true })       // a re-add is newest
  assert.deepEqual(single.view.get().map(r => r.id), ['b', 'c', 'a'])

  const bulk = make()
  bulk.store.bulk(s => {
    s.upsert({ id: 'a', n: 1, live: false })
    s.upsert({ id: 'c', n: 1, live: true })
    s.remove('a')
    s.upsert({ id: 'a', n: 1, live: true })
  })
  assert.deepEqual(bulk.view.get().map(r => r.id), single.view.get().map(r => r.id))
})

test('an index read in the middle of a bulk sees the writes so far', () => {
  const s = build(11)
  s.store.bulk(store => {
    store.upsert({ id: 'fresh', n: 3, live: true })
    store.upsert({ id: 'r1', n: 3, live: false })
    assert.ok(s.index.get(true).some(r => r.id === 'fresh'))
    assert.ok(s.index.get(false).some(r => r.id === 'r1'))
    assert.ok(!s.index.get(true).some(r => r.id === 'r1'))
  })
  assert.ok(s.index.get(true).some(r => r.id === 'fresh'))
})

test('a view disposed in the middle of a bulk is not republished', () => {
  const store = createLiveStore<R>({ initial: [{ id: 'a', n: 1, live: true }] })
  const view = store.view(rec => rec.live)
  let told = 0
  view.subscribe(() => { told += 1 })
  store.bulk(s => {
    s.upsert({ id: 'b', n: 2, live: true })
    view.dispose()
  })
  assert.deepEqual(view.get(), [])
  assert.equal(told, 0)
})

test('an older record whose key comes to equal a newer one moves ahead of it', () => {
  const make = () => {
    const store = createLiveStore<R>()
    const view = store.view(() => true, { compare: (x, y) => x.n - y.n })
    store.upsert({ id: 'a', n: 2, live: true })
    store.upsert({ id: 'b', n: 1, live: true })
    return { store, view }
  }
  const single = make()
  assert.deepEqual(single.view.get().map(r => r.id), ['b', 'a'])
  single.store.upsert({ id: 'a', n: 1, live: true })
  assert.deepEqual(single.view.get().map(r => r.id), ['a', 'b'], 'a was inserted first')
  const bulk = make()
  bulk.store.bulk(s => { s.upsert({ id: 'a', n: 1, live: true }) })
  assert.deepEqual(bulk.view.get().map(r => r.id), ['a', 'b'])
})

test('a nested bulk publishes once, at the end of the outermost bulk', () => {
  const store = createLiveStore<R>({ initial: [{ id: 'a', n: 1, live: true }] })
  const view = store.view(rec => rec.live)
  let told = 0
  view.subscribe(() => { told += 1 })
  store.bulk(outer => {
    outer.upsert({ id: 'b', n: 2, live: true })
    outer.bulk(inner => {
      inner.upsert({ id: 'c', n: 3, live: true })
      assert.deepEqual(inner.all().map(r => r.id), ['a', 'b', 'c'])
    })
    assert.equal(told, 0, 'nothing is published when the inner bulk ends')
    outer.upsert({ id: 'd', n: 4, live: true })
  })
  assert.equal(told, 1)
  assert.deepEqual(view.get().map(r => r.id), ['a', 'b', 'c', 'd'])
})

test('a bulk that throws leaves the published state matching the records', () => {
  const store = createLiveStore<R>({ initial: [{ id: 'a', n: 1, live: true }] })
  const view = store.view(rec => rec.live, { compare: (x, y) => x.n - y.n })
  const index = store.index('live', rec => rec.live)
  assert.throws(() => store.bulk(s => {
    s.upsert({ id: 'b', n: 0, live: true })
    s.remove('a')
    throw new Error('boom')
  }), /boom/)
  const ids = store.all().map(r => r.id)
  // Whatever the writes before the throw did, every reader agrees with the records.
  assert.deepEqual(ids, [...store.all()].map(r => r.id))
  assert.deepEqual(view.get().map(r => r.id), store.all().filter(r => r.live).sort((x, y) => x.n - y.n).map(r => r.id))
  assert.deepEqual(index.get(true).map(r => r.id), store.all().filter(r => r.live).map(r => r.id))
  // And the store keeps working.
  store.upsert({ id: 'c', n: 5, live: true })
  assert.ok(view.get().some(r => r.id === 'c'))
})

test('a write from a listener during notification is applied and published', () => {
  const store = createLiveStore<R>({ initial: [{ id: 'a', n: 1, live: true }] })
  const view = store.view(rec => rec.live)
  let reentered = false
  store.listen(() => {
    if (reentered) return
    reentered = true
    store.bulk(s => { s.upsert({ id: 'from-listener', n: 9, live: true }) })
  })
  store.bulk(s => { s.upsert({ id: 'b', n: 2, live: true }) })
  assert.deepEqual(view.get().map(r => r.id), ['a', 'b', 'from-listener'])
  assert.deepEqual(store.all().map(r => r.id), ['a', 'b', 'from-listener'])
})
