// Runs the daemon's closure walks off its main thread
// (daemon/disk-source-members.mjs).
import { parentPort } from 'node:worker_threads'
import { computeDiskSourceMembers } from './disk-source-members.mjs'
import { scanTexDependencyClosure } from '../shared/tex-deps.mjs'

const jobs = {
  diskSourceMembers: args => computeDiskSourceMembers(args),
  texClosure: args => scanTexDependencyClosure(...args),
}

parentPort.on('message', async ({ id, job, args }) => {
  try {
    if (!jobs[job]) throw new Error(`the closure walk worker has no job named ${job}`)
    parentPort.postMessage({ id, result: await jobs[job](args) })
  } catch (error) {
    parentPort.postMessage({ id, error: { message: String(error?.message || error), stack: error?.stack || null } })
  }
})
