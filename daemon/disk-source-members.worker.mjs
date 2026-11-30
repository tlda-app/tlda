// Runs computeDiskSourceMembers off the daemon's main thread
// (daemon/disk-source-members.mjs).
import { parentPort } from 'node:worker_threads'
import { computeDiskSourceMembers } from './disk-source-members.mjs'

parentPort.on('message', async ({ id, args }) => {
  try {
    parentPort.postMessage({ id, result: await computeDiskSourceMembers(args) })
  } catch (error) {
    parentPort.postMessage({ id, error: { message: String(error?.message || error), stack: error?.stack || null } })
  }
})
