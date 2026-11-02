import { parentPort, workerData } from 'node:worker_threads'
import { linkBook } from './book-link.mjs'

const logs = []
try {
  const report = linkBook({ ...workerData, log: line => logs.push(line) })
  parentPort.postMessage({ report, logs })
} catch (error) {
  parentPort.postMessage({ error, logs })
} finally {
  parentPort.close()
}
