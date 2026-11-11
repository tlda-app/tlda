import { parentPort, workerData } from 'node:worker_threads'
import { diff } from '@codemirror/merge'

parentPort.postMessage(diff(workerData.before, workerData.after))
parentPort.close()
