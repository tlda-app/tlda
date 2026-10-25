import { atom, transact } from '@tldraw/state'

export type Id = string
export interface Rec {
  id: Id
}

export type Delta<T extends Rec> =
  | { kind: 'add'; rec: T }
  | { kind: 'update'; id: Id; rec: T; prev: T }
  | { kind: 'remove'; id: Id; prev: T }

export type Filter<T> = (rec: T) => boolean

export interface Index<T extends Rec, K> {
  get(key: K): readonly T[]
  keys(): IterableIterator<K>
}

export interface LiveView<T extends Rec> {
  readonly list: readonly T[]
  get(): readonly T[]
  subscribe(cb: (list: readonly T[], delta: Delta<T>) => void): () => void
  readonly size: number
  dispose(): void
}

export interface LiveStore<T extends Rec> {
  upsert(rec: T): Delta<T>
  remove(id: Id): Delta<T> | null
  get(id: Id): T | undefined
  has(id: Id): boolean
  all(): readonly T[]
  readonly size: number
  index<K>(name: string, keyOf: (rec: T) => K | readonly K[]): Index<T, K>
  view(filter: Filter<T>, opts?: { key?: string; compare?: (a: T, b: T) => number }): LiveView<T>
  listen(cb: (delta: Delta<T>) => void): () => void
  bulk(fn: (s: LiveStore<T>) => void): void
  dispose(): void
}

type AtomLike<V> = {
  get(): V
  set(value: V): V
}

const EMPTY: readonly never[] = Object.freeze([])

function makeAtom<V>(name: string, value: V): AtomLike<V> {
  return atom(name, value) as AtomLike<V>
}

function toKeySet<K>(keys: K | readonly K[]): Set<K> {
  return new Set(Array.isArray(keys) ? keys : [keys])
}

function removeById<T extends Rec>(list: readonly T[], id: Id): readonly T[] {
  const index = list.findIndex((rec) => rec.id === id)
  if (index === -1) return list
  return [...list.slice(0, index), ...list.slice(index + 1)]
}

function replaceById<T extends Rec>(list: readonly T[], rec: T): readonly T[] {
  const index = list.findIndex((item) => item.id === rec.id)
  if (index === -1) return list
  const next = list.slice()
  next[index] = rec
  return next
}

function insertSorted<T extends Rec>(
  list: readonly T[],
  rec: T,
  compare: (a: T, b: T) => number
): readonly T[] {
  const index = list.findIndex((item) => compare(rec, item) < 0)
  if (index === -1) return [...list, rec]
  return [...list.slice(0, index), rec, ...list.slice(index)]
}

type Bucket<T extends Rec> = {
  list: readonly T[]
  atom: AtomLike<readonly T[]>
}

class MaintainedIndex<T extends Rec, K> implements Index<T, K> {
  private readonly name: string
  private readonly keyOf: (rec: T) => K | readonly K[]
  private readonly orderOf: (id: Id) => number
  private readonly buckets = new Map<K, Bucket<T>>()

  constructor(name: string, keyOf: (rec: T) => K | readonly K[], orderOf: (id: Id) => number) {
    this.name = name
    this.keyOf = keyOf
    this.orderOf = orderOf
  }

  // Inside a store bulk the buckets are not rebuilt per record; the index is
  // marked stale and rebuilt once when the bulk ends. A read in the middle of
  // the bulk computes from the store without publishing.
  private staleSource: (() => readonly T[]) | null = null

  get(key: K): readonly T[] {
    if (this.staleSource) return this.grouped(this.staleSource()).get(key) ?? EMPTY
    return this.buckets.get(key)?.atom.get() ?? EMPTY
  }

  // The set of keys is exact; their iteration order is not part of the
  // contract (a bulk rebuild and per-write updates can order a key that was
  // emptied and refilled differently), and no caller iterates keys().
  keys(): IterableIterator<K> {
    if (this.staleSource) return this.grouped(this.staleSource()).keys()
    return this.buckets.keys()
  }

  markStale(source: () => readonly T[]): void {
    this.staleSource = source
  }

  // Rebuild every bucket from the records, keeping each existing bucket's atom
  // so its subscribers stay attached.
  refresh(): void {
    const source = this.staleSource
    this.staleSource = null
    if (!source) return
    const next = this.grouped(source())
    for (const [key, bucket] of this.buckets) {
      if (next.has(key)) continue
      bucket.atom.set(EMPTY)
      this.buckets.delete(key)
    }
    for (const [key, list] of next) {
      const bucket = this.getOrCreateBucket(key)
      if (bucket.list.length === list.length && bucket.list.every((rec, i) => rec === list[i])) continue
      bucket.list = list
      bucket.atom.set(list)
    }
  }

  // Records per key, in store insertion order: what the per-write path keeps.
  private grouped(all: readonly T[]): Map<K, readonly T[]> {
    const out = new Map<K, T[]>()
    for (const rec of all) {
      for (const key of toKeySet(this.keyOf(rec))) {
        const list = out.get(key)
        if (list) list.push(rec)
        else out.set(key, [rec])
      }
    }
    return out
  }

  add(rec: T): void {
    for (const key of toKeySet(this.keyOf(rec))) {
      this.addToBucket(key, rec)
    }
  }

  update(prev: T, rec: T): void {
    const oldKeys = toKeySet(this.keyOf(prev))
    const newKeys = toKeySet(this.keyOf(rec))

    for (const key of oldKeys) {
      if (!newKeys.has(key)) this.removeFromBucket(key, prev.id)
    }
    for (const key of newKeys) {
      if (oldKeys.has(key)) this.replaceInBucket(key, rec)
      else this.insertIntoBucket(key, rec)
    }
  }

  remove(prev: T): void {
    for (const key of toKeySet(this.keyOf(prev))) {
      this.removeFromBucket(key, prev.id)
    }
  }

  clear(): void {
    for (const bucket of this.buckets.values()) bucket.atom.set(EMPTY)
    this.buckets.clear()
  }

  private addToBucket(key: K, rec: T): void {
    const bucket = this.getOrCreateBucket(key)
    bucket.list = [...bucket.list, rec]
    bucket.atom.set(bucket.list)
  }

  private insertIntoBucket(key: K, rec: T): void {
    const bucket = this.getOrCreateBucket(key)
    const recOrder = this.orderOf(rec.id)
    const index = bucket.list.findIndex((item) => this.orderOf(item.id) > recOrder)
    if (index === -1) {
      bucket.list = [...bucket.list, rec]
    } else {
      bucket.list = [...bucket.list.slice(0, index), rec, ...bucket.list.slice(index)]
    }
    bucket.atom.set(bucket.list)
  }

  private replaceInBucket(key: K, rec: T): void {
    const bucket = this.buckets.get(key)
    if (!bucket) return
    bucket.list = replaceById(bucket.list, rec)
    bucket.atom.set(bucket.list)
  }

  private removeFromBucket(key: K, id: Id): void {
    const bucket = this.buckets.get(key)
    if (!bucket) return
    bucket.list = removeById(bucket.list, id)
    if (bucket.list.length === 0) {
      bucket.atom.set(EMPTY)
      this.buckets.delete(key)
    } else {
      bucket.atom.set(bucket.list)
    }
  }

  private getOrCreateBucket(key: K): Bucket<T> {
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { list: EMPTY, atom: makeAtom(`${this.name}:${String(key)}`, EMPTY) }
      this.buckets.set(key, bucket)
    }
    return bucket
  }
}

type ViewSubscriber<T extends Rec> = (list: readonly T[], delta: Delta<T>) => void

// Optional diagnostic observer. `shared/` is imported by the server too, so this
// file must not import the browser logger; the browser injects a sink instead.
// Both events below are otherwise INVISIBLE — the code's `if (this.disposed)
// return` guards fail silently, which is precisely the shape of bug that leaves
// a panel alive-looking and never updating.
export type LiveStoreObserver = {
  onDisposedViewTouched?: (key: string, op: 'notify' | 'subscribe' | 'retain') => void
  onViewRef?: (key: string, how: 'create' | 'retain' | 'release', refCount: number) => void
}
let _observer: LiveStoreObserver | null = null
export function setLiveStoreObserver(observer: LiveStoreObserver | null): void { _observer = observer }

class MaintainedView<T extends Rec> implements LiveView<T> {
  readonly filter: Filter<T>
  private readonly atom: AtomLike<readonly T[]>
  private readonly subscribers = new Set<ViewSubscriber<T>>()
  private readonly onZeroRefs: (view: MaintainedView<T>) => void
  private readonly orderOf: (id: Id) => number
  private readonly compare?: (a: T, b: T) => number
  private disposed = false
  private refCount = 1
  private current: readonly T[]
  readonly viewKey: string

  constructor(
    filter: Filter<T>,
    initial: readonly T[],
    onZeroRefs: (view: MaintainedView<T>) => void,
    orderOf: (id: Id) => number,
    key?: string,
    compare?: (a: T, b: T) => number
  ) {
    this.filter = filter
    this.onZeroRefs = onZeroRefs
    this.orderOf = orderOf
    // One total order for every path that places a record — insert, the
    // in-place fast path, and a bulk rebuild: the view's key, then store
    // insertion order among records the key ranks equal. An update that leaves
    // the key unchanged then leaves the record where it was.
    this.compare = compare
      ? (a: T, b: T) => compare(a, b) || (orderOf(a.id) - orderOf(b.id))
      : undefined
    this.current = this.compare ? [...initial].sort(this.compare) : initial
    this.viewKey = key ?? 'anon'
    this.atom = makeAtom(`live-view:${this.viewKey}`, this.current)
  }

  // Inside a store bulk the view is not rebuilt per record; it is marked stale
  // and rebuilt once when the bulk ends. A read in the middle of the bulk
  // computes the current contents from the store without publishing them.
  private staleSource: (() => readonly T[]) | null = null

  get list(): readonly T[] {
    return this.get()
  }

  get size(): number {
    return this.list.length
  }

  get(): readonly T[] {
    if (this.staleSource) return this.contentsOf(this.staleSource())
    return this.atom.get()
  }

  markStale(source: () => readonly T[]): void {
    this.staleSource = source
  }

  refresh(): void {
    const source = this.staleSource
    this.staleSource = null
    if (!source || this.disposed) return
    this.current = this.contentsOf(source())
    this.atom.set(this.current)
  }

  // All records passing the filter, in store insertion order, sorted when the
  // view has a comparator (stable, so ties keep insertion order).
  private contentsOf(all: readonly T[]): readonly T[] {
    const matching = all.filter(this.filter)
    return this.compare ? matching.sort(this.compare) : matching
  }

  subscribe(cb: ViewSubscriber<T>): () => void {
    if (this.disposed) { _observer?.onDisposedViewTouched?.(this.viewKey, 'subscribe'); return () => {} }
    this.subscribers.add(cb)
    return () => {
      this.subscribers.delete(cb)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.refCount -= 1
    _observer?.onViewRef?.(this.viewKey, 'release', this.refCount)
    if (this.refCount > 0) return
    this.forceDispose()
    this.onZeroRefs(this)
  }

  forceDispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.refCount = 0
    this.subscribers.clear()
    this.staleSource = null
    this.current = EMPTY
    this.atom.set(EMPTY)
  }

  retain(): void {
    // A retain() on a disposed view is a NO-OP that still hands the caller the
    // corpse. Report it — silently succeeding here is indistinguishable from
    // working, and the caller then subscribes to something that never notifies.
    if (this.disposed) { _observer?.onDisposedViewTouched?.(this.viewKey, 'retain'); return }
    this.refCount += 1
    _observer?.onViewRef?.(this.viewKey, 'retain', this.refCount)
  }

  applyAdd(rec: T): boolean {
    if (!this.filter(rec)) return false
    this.current = this.compare ? insertSorted(this.current, rec, this.compare) : [...this.current, rec]
    this.atom.set(this.current)
    return true
  }

  applyUpdate(prev: T, rec: T): boolean {
    const was = this.filter(prev)
    const now = this.filter(rec)
    if (!was && !now) return false
    if (!was && now) {
      this.current = this.compare ? insertSorted(this.current, rec, this.compare) : this.insertByOrder(rec)
    } else if (was && !now) {
      this.current = removeById(this.current, prev.id)
    } else {
      if (this.compare) {
        const index = this.current.findIndex((item) => item.id === prev.id)
        const before = index > 0 ? this.current[index - 1] : undefined
        const after = index >= 0 ? this.current[index + 1] : undefined
        const staysAtIndex =
          prev.id === rec.id &&
          index >= 0 &&
          (before === undefined || this.compare(rec, before) >= 0) &&
          (after === undefined || this.compare(rec, after) < 0)
        if (staysAtIndex) {
          const updated = this.current.slice()
          updated[index] = rec
          this.current = updated
        } else {
          this.current = insertSorted(removeById(this.current, prev.id), rec, this.compare)
        }
      } else {
        this.current = replaceById(this.current, rec)
      }
    }
    this.atom.set(this.current)
    return true
  }

  private insertByOrder(rec: T): readonly T[] {
    const recOrder = this.orderOf(rec.id)
    const index = this.current.findIndex((item) => this.orderOf(item.id) > recOrder)
    if (index === -1) return [...this.current, rec]
    return [...this.current.slice(0, index), rec, ...this.current.slice(index)]
  }

  applyRemove(prev: T): boolean {
    if (!this.filter(prev)) return false
    this.current = removeById(this.current, prev.id)
    this.atom.set(this.current)
    return true
  }

  notify(delta: Delta<T>): void {
    if (this.disposed) { _observer?.onDisposedViewTouched?.(this.viewKey, 'notify'); return }
    const list = this.atom.get()
    for (const cb of [...this.subscribers]) cb(list, delta)
  }
}

export function createLiveStore<T extends Rec>(opts?: { initial?: Iterable<T> }): LiveStore<T> {
  return new LiveStoreImpl(opts)
}

class LiveStoreImpl<T extends Rec> implements LiveStore<T> {
  private readonly byId = new Map<Id, T>()
  private readonly insertionOrder = new Map<Id, number>()
  private readonly allAtom = makeAtom<readonly T[]>('live-store:all', EMPTY)
  private nextOrder = 0
  private indexes = new Map<string, MaintainedIndex<T, unknown>>()
  private views = new Set<MaintainedView<T>>()
  private keyedViews = new Map<string, MaintainedView<T>>()
  private listeners = new Set<(delta: Delta<T>) => void>()
  private pendingDeltas: Delta<T>[] = []
  private changedViews = new Map<MaintainedView<T>, Delta<T>>()
  private notifyDepth = 0
  private bulkDepth = 0
  private disposed = false
  // A bulk of k writes into n records used to copy the record list, every
  // affected view's list and every index bucket, once per write: k * n. A
  // reconnect refreshing 3,442 agents took ~600 ms that way (2026-10-25). Inside
  // a bulk they are now rebuilt once, when the outermost bulk ends.
  private allStale = false
  private allSnapshot: readonly T[] | null = null
  private staleViews = new Set<MaintainedView<T>>()
  private staleIndexes = new Set<MaintainedIndex<T, unknown>>()

  constructor(opts?: { initial?: Iterable<T> }) {
    if (opts?.initial) {
      const initial = Array.from(opts.initial)
      for (const rec of initial) {
        this.byId.set(rec.id, rec)
        if (!this.insertionOrder.has(rec.id)) this.insertionOrder.set(rec.id, this.nextOrder++)
      }
      this.allAtom.set(Array.from(this.byId.values()))
    }
  }

  get size(): number {
    return this.byId.size
  }

  upsert(rec: T): Delta<T> {
    this.assertActive()
    const prev = this.byId.get(rec.id)
    const delta: Delta<T> = prev
      ? { kind: 'update', id: rec.id, rec, prev }
      : { kind: 'add', rec }
    this.applyDelta(delta)
    return delta
  }

  remove(id: Id): Delta<T> | null {
    this.assertActive()
    const prev = this.byId.get(id)
    if (!prev) return null
    const delta: Delta<T> = { kind: 'remove', id, prev }
    this.applyDelta(delta)
    return delta
  }

  get(id: Id): T | undefined {
    return this.byId.get(id)
  }

  has(id: Id): boolean {
    return this.byId.has(id)
  }

  all(): readonly T[] {
    if (this.allStale) return this.currentAll()
    return this.allAtom.get()
  }

  // The record list as it stands mid-bulk: byId keeps insertion order, with an
  // update in place and a re-add at the end, which is the order the per-write
  // path maintains.
  private currentAll(): readonly T[] {
    this.allSnapshot ??= Array.from(this.byId.values())
    return this.allSnapshot
  }

  index<K>(name: string, keyOf: (rec: T) => K | readonly K[]): Index<T, K> {
    this.assertActive()
    const existing = this.indexes.get(name)
    if (existing) return existing as Index<T, K>
    const index = new MaintainedIndex<T, K>(
      `live-index:${name}`,
      keyOf,
      (id) => this.insertionOrder.get(id) ?? Number.MAX_SAFE_INTEGER
    )
    for (const rec of this.all()) index.add(rec)
    this.indexes.set(name, index as MaintainedIndex<T, unknown>)
    return index
  }

  view(filter: Filter<T>, opts?: { key?: string; compare?: (a: T, b: T) => number }): LiveView<T> {
    this.assertActive()
    const key = opts?.key
    if (key) {
      const existing = this.keyedViews.get(key)
      if (existing) {
        existing.retain()
        return existing
      }
    }

    const view = new MaintainedView<T>(
      filter,
      this.all().filter(filter),
      (deadView) => {
        this.views.delete(deadView)
        this.staleViews.delete(deadView)
        if (key) this.keyedViews.delete(key)
      },
      (id) => this.insertionOrder.get(id) ?? Number.MAX_SAFE_INTEGER,
      key,
      opts?.compare
    )
    this.views.add(view)
    if (key) _observer?.onViewRef?.(key, 'create', 1)
    if (key) this.keyedViews.set(key, view)
    return view
  }

  listen(cb: (delta: Delta<T>) => void): () => void {
    this.assertActive()
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  bulk(fn: (s: LiveStore<T>) => void): void {
    this.assertActive()
    this.bulkDepth += 1
    try {
      transact(() => fn(this))
    } finally {
      this.bulkDepth -= 1
      if (this.bulkDepth === 0) {
        this.publishBulk()
        this.flushNotifications()
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.byId.clear()
    this.allAtom.set(EMPTY)
    for (const index of this.indexes.values()) index.clear()
    this.indexes.clear()
    for (const view of this.views) view.forceDispose()
    this.views.clear()
    this.keyedViews.clear()
    this.listeners.clear()
    this.pendingDeltas = []
    this.changedViews.clear()
    this.staleViews.clear()
    this.staleIndexes.clear()
    this.allStale = false
    this.allSnapshot = null
  }

  private applyDelta(delta: Delta<T>): void {
    transact(() => {
      if (delta.kind === 'add') this.applyAdd(delta.rec)
      else if (delta.kind === 'update') this.applyUpdate(delta.prev, delta.rec)
      else this.applyRemove(delta.prev)
    })
    this.queueNotifications(delta)
  }

  private applyAdd(rec: T): void {
    this.byId.set(rec.id, rec)
    this.insertionOrder.set(rec.id, this.nextOrder++)
    if (this.bulkDepth > 0) this.markAllStale()
    else this.allAtom.set([...this.allAtom.get(), rec])
    for (const index of this.indexes.values()) {
      if (this.bulkDepth > 0) this.markIndexStale(index)
      else index.add(rec)
    }
    for (const view of this.views) {
      const changed = this.bulkDepth > 0 ? this.markViewStale(view, view.filter(rec)) : view.applyAdd(rec)
      if (changed) this.changedViews.set(view, { kind: 'add', rec })
    }
  }

  private applyUpdate(prev: T, rec: T): void {
    this.byId.set(rec.id, rec)
    if (this.bulkDepth > 0) this.markAllStale()
    else this.allAtom.set(replaceById(this.allAtom.get(), rec))
    for (const index of this.indexes.values()) {
      if (this.bulkDepth > 0) this.markIndexStale(index)
      else index.update(prev, rec)
    }
    for (const view of this.views) {
      const changed = this.bulkDepth > 0
        ? this.markViewStale(view, view.filter(prev) || view.filter(rec))
        : view.applyUpdate(prev, rec)
      if (changed) this.changedViews.set(view, { kind: 'update', id: rec.id, rec, prev })
    }
  }

  private applyRemove(prev: T): void {
    this.byId.delete(prev.id)
    this.insertionOrder.delete(prev.id)
    if (this.bulkDepth > 0) this.markAllStale()
    else this.allAtom.set(removeById(this.allAtom.get(), prev.id))
    for (const index of this.indexes.values()) {
      if (this.bulkDepth > 0) this.markIndexStale(index)
      else index.remove(prev)
    }
    for (const view of this.views) {
      const changed = this.bulkDepth > 0 ? this.markViewStale(view, view.filter(prev)) : view.applyRemove(prev)
      if (changed) this.changedViews.set(view, { kind: 'remove', id: prev.id, prev })
    }
  }

  private markAllStale(): void {
    this.allStale = true
    this.allSnapshot = null
  }

  private markIndexStale(index: MaintainedIndex<T, unknown>): void {
    if (this.staleIndexes.has(index)) return
    index.markStale(() => this.currentAll())
    this.staleIndexes.add(index)
  }

  private markViewStale(view: MaintainedView<T>, affected: boolean): boolean {
    if (!affected) return false
    view.markStale(() => this.currentAll())
    this.staleViews.add(view)
    return true
  }

  // End of the outermost bulk: publish the record list and each affected view
  // once, in one transaction, before listeners and view subscribers are told.
  private publishBulk(): void {
    if (!this.allStale && this.staleViews.size === 0 && this.staleIndexes.size === 0) return
    transact(() => {
      if (this.allStale) this.allAtom.set(this.currentAll())
      for (const index of this.staleIndexes) index.refresh()
      this.staleIndexes.clear()
      for (const view of this.staleViews) view.refresh()
      this.staleViews.clear()
      this.allStale = false
      this.allSnapshot = null
    })
  }

  private queueNotifications(delta: Delta<T>): void {
    this.pendingDeltas.push(delta)
    if (this.bulkDepth === 0) this.flushNotifications()
  }

  private flushNotifications(): void {
    if (this.notifyDepth > 0) return
    this.notifyDepth += 1
    try {
      while (this.pendingDeltas.length > 0 && !this.disposed) {
        const deltas = this.pendingDeltas
        this.pendingDeltas = []
        const changedViews = this.changedViews
        this.changedViews = new Map()
        const notificationDelta = deltas[deltas.length - 1]
        for (const listener of [...this.listeners]) listener(notificationDelta)
        for (const [view, delta] of changedViews) view.notify(delta)
      }
    } finally {
      this.notifyDepth -= 1
    }
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('LiveStore has been disposed')
  }
}
