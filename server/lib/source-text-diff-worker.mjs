import { parentPort, workerData } from 'node:worker_threads'
import { sourceTextDiffRanges } from './source-text-diff-ranges.mjs'

parentPort.postMessage(sourceTextDiffRanges(workerData.before, workerData.after))
parentPort.close()
