import { Worker } from 'node:worker_threads'

/** Compute the existing precise character diff without blocking requests. */
export function sourceTextDiff(before, after) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./source-text-diff-worker.mjs', import.meta.url), {
      workerData: { before, after },
    })
    let changes = null
    let failure = null
    worker.on('message', result => { changes = result })
    worker.on('error', error => { failure = error })
    worker.on('exit', code => {
      if (failure) reject(failure)
      else if (code !== 0 || !changes) reject(new Error(`Source text diff exited ${code} without a result`))
      else resolve(changes)
    })
  })
}
