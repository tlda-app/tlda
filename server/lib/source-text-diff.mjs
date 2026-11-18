import { Worker } from 'node:worker_threads'

/** Compute character changes off the request loop, or retain the room on failure. */
export function sourceTextDiff(before, after, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./source-text-diff-worker.mjs', import.meta.url), {
      workerData: { before, after },
    })
    let changes = null
    let failure = null
    // A pathological changed span must not hold publication beyond its RPC
    // deadline. No changes are applied until this worker exits successfully.
    const timer = setTimeout(() => {
      failure = new Error(`Source text diff exceeded ${timeoutMs} ms; live editor text is retained`)
      void worker.terminate()
    }, timeoutMs)
    worker.on('message', result => { changes = result })
    worker.on('error', error => { failure = error })
    worker.on('exit', code => {
      clearTimeout(timer)
      if (failure) reject(failure)
      else if (code !== 0 || !changes) reject(new Error(`Source text diff exited ${code} without a result`))
      else resolve(changes)
    })
  })
}
