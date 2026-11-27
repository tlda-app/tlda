import { Worker } from 'node:worker_threads'

export class ProjectFilesStoreClient {
  constructor(projectsDir) {
    this._seq = 0
    this._pending = new Map()
    this._closed = false
    const primary = this._spawnWorker({ projectsDir })
    const search = this._spawnWorker({ projectsDir, searchOnly: true })
    this._worker = primary.worker
    this._searchWorker = search.worker
    this._ready = Promise.all([primary.ready, search.ready]).then(() => undefined)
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
  searchContent(query, options = {}) { return this._call('searchContent', { query, options }, this._searchWorker) }
  documentAssociations(project, documents) { return this._call('documentAssociations', { project, documents }, this._searchWorker) }
  checkpointProjectPart(payload) { return this._call('checkpoint-project-part', payload) }

  async close() {
    if (this._closed) return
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
