import { Worker } from 'node:worker_threads'

// How long one document search may run on the search worker. The worker is a
// thread doing synchronous work, so nothing reaches it mid-query; the only way
// to stop a query is to end the thread. Without a bound a search that did not
// finish held the worker, and every document search behind it waited, for as
// long as it ran: 4+ minutes on testing for `the` (2026-11-30).
export const DEFAULT_DOCUMENT_SEARCH_TIMEOUT_MS = 10_000
const documentSearchTimeoutMs = () => Number(process.env.TLDA_DOCUMENT_SEARCH_TIMEOUT_MS) > 0
  ? Number(process.env.TLDA_DOCUMENT_SEARCH_TIMEOUT_MS)
  : DEFAULT_DOCUMENT_SEARCH_TIMEOUT_MS

export class ProjectFilesStoreClient {
  constructor(projectsDir) {
    this._seq = 0
    this._pending = new Map()
    this._closed = false
    this._projectsDir = projectsDir
    const primary = this._spawnWorker({ projectsDir })
    const search = this._spawnWorker({ projectsDir, searchOnly: true })
    this._worker = primary.worker
    this._searchWorker = search.worker
    this._ready = Promise.all([primary.ready, search.ready]).then(() => undefined)
    // The search worker gets one request at a time, so the one running is
    // known and a deadline can end it alone: the requests behind it wait here
    // and go to the replacement worker.
    this._searchQueue = []
    this._searchRunning = null
    this._watchSearchReady(search.ready)
  }

  // A replacement worker loads its NLP model before it can answer; that time
  // is not the query's, so a request waits for it here rather than on the clock.
  _watchSearchReady(ready) {
    this._searchIsReady = false
    ready.then(() => {
      this._searchIsReady = true
      this._drainSearch()
    }, () => {})
  }

  _searchCall(method, payload) {
    if (this._closed) return Promise.reject(new Error('project files store is closed'))
    return new Promise((resolve, reject) => {
      this._searchQueue.push({ method, payload, resolve, reject, queuedAt: performance.now() })
      this._drainSearch()
    })
  }

  _drainSearch() {
    if (this._searchRunning || !this._searchQueue.length || this._closed || !this._searchIsReady) return
    const request = this._searchQueue.shift()
    const id = ++this._seq
    this._searchRunning = { ...request, id, startedAt: performance.now() }
    const settle = fn => value => {
      if (this._searchRunning?.id === id) {
        clearTimeout(this._searchRunning.timer)
        this._searchRunning = null
      }
      fn(value)
      this._drainSearch()
    }
    this._pending.set(id, { resolve: settle(request.resolve), reject: settle(request.reject) })
    if (request.method === 'searchContent') {
      const timeoutMs = documentSearchTimeoutMs()
      this._searchRunning.timer = setTimeout(() => this._timeOutSearch(id, timeoutMs), timeoutMs)
      this._searchRunning.timer.unref?.()
    }
    this._searchWorker.postMessage({ id, method: request.method, ...request.payload })
  }

  _timeOutSearch(id, timeoutMs) {
    const running = this._searchRunning
    if (!running || running.id !== id) return
    const options = running.payload.options || {}
    const shape = {
      queryChars: String(running.payload.query || '').length,
      terms: String(running.payload.query || '').trim().split(/\s+/).filter(Boolean).length,
      limit: options.limit ?? null,
      bounded: !!(options.since || options.before),
      project: options.project ? 1 : 0,
    }
    const waitedMs = Math.round(running.startedAt - running.queuedAt)
    console.warn(`[document-search] TIMEOUT after ${timeoutMs}ms ${JSON.stringify(shape)}; ${this._searchQueue.length} queued behind it`)
    const pending = this._pending.get(id)
    this._pending.delete(id)
    const old = this._searchWorker
    // A fresh worker before the old one is ended: the exit of the old one
    // must not look like a crash of the store.
    const replacement = this._spawnWorker({ projectsDir: this._projectsDir, searchOnly: true })
    this._searchWorker = replacement.worker
    this._watchSearchReady(replacement.ready)
    old.removeAllListeners('exit')
    old.removeAllListeners('error')
    old.terminate().catch(() => {})
    pending?.reject(new Error(
      `document search stopped: searchContent() ran ${timeoutMs}ms on the project files search worker without answering `
      + `(query ${shape.queryChars} characters in ${shape.terms} terms, limit ${shape.limit}, `
      + `${shape.bounded ? 'date-bounded' : 'unbounded'}${shape.project ? ', one project' : ''}; it waited ${waitedMs}ms before starting). `
      + `The worker was ended and replaced; the ${this._searchQueue.length} document request(s) queued behind it run on the new one. `
      + `Bound: TLDA_DOCUMENT_SEARCH_TIMEOUT_MS.`,
    ))
  }

  _spawnWorker(workerData) {
    const worker = new Worker(new URL('./project-files-store.worker.mjs', import.meta.url), {
      workerData,
    })
    let resolveReady
    let rejectReady
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    worker.on('message', message => {
      if (message.kind === 'ready') {
        resolveReady()
        return
      }
      const pending = this._pending.get(message.id)
      if (!pending) return
      this._pending.delete(message.id)
      if (message.error) {
        const error = new Error(message.error.message)
        error.workerStack = message.error.stack
        pending.reject(error)
      } else {
        pending.resolve(message.result)
      }
    })
    worker.on('error', error => {
      rejectReady(error)
      this._fail(error)
    })
    worker.on('exit', code => {
      if (!this._closed) {
        const error = new Error(`project files worker exited (${code})`)
        rejectReady(error)
        this._fail(error)
      }
    })
    return { worker, ready }
  }

  _fail(error) {
    for (const pending of this._pending.values()) pending.reject(error)
    this._pending.clear()
  }

  _call(method, payload, worker = this._worker) {
    if (this._closed) return Promise.reject(new Error('project files store is closed'))
    const id = ++this._seq
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject })
      worker.postMessage({ id, method, ...payload })
    })
  }

  ready() { return this._ready }
  listProjects() { return this._call('list-projects', {}) }
  projectMeta() { return this._call('project-meta', {}) }
  readProject(project) { return this._call('read-project', { project }) }
  resolveProjectName(project) { return this._call('resolve-project-name', { project }) }
  renameProject(project, to) { return this._call('rename-project', { project, to }) }
  updateProject(project, updates, condition = null) { return this._call('update-project', { project, updates, condition }) }
  read(project) { return this._call('read', { project }) }
  replace(project, paths) { return this._call('replace', { project, paths }) }
  searchContent(query, options = {}) { return this._searchCall('searchContent', { query, options }) }
  documentAssociations(project, documents) { return this._searchCall('documentAssociations', { project, documents }) }
  checkpointProjectPart(payload) { return this._call('checkpoint-project-part', payload) }

  async close() {
    if (this._closed) return
    for (const request of this._searchQueue.splice(0)) request.reject(new Error('project files store is closed'))
    if (this._searchRunning) clearTimeout(this._searchRunning.timer)
    const closeWorker = (worker) => {
      const id = ++this._seq
      return new Promise((resolve, reject) => {
        this._pending.set(id, { resolve, reject })
        worker.postMessage({ id, kind: 'close' })
      })
    }
    await Promise.all([closeWorker(this._worker), closeWorker(this._searchWorker)])
    this._closed = true
    await Promise.all([this._worker.terminate(), this._searchWorker.terminate()])
  }
}
