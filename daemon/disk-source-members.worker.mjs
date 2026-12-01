// Runs the daemon's closure walks off its main thread
// (daemon/disk-source-members.mjs).
import { parentPort } from 'node:worker_threads'
import { computeDiskSourceMembers, documentClosure } from './disk-source-members.mjs'
import { createTexClosureMemo, scanTexDependencyClosure } from '../shared/tex-deps.mjs'
import { scanMarkdownDependencyClosure } from '../shared/markdown-deps.mjs'

// settledTreeWalks' memos, held until the caller forgets its tree.
const treeMemos = new Map()

const withMemo = ({ treeMemo, ...options }) => {
  if (!treeMemo) return options
  if (!treeMemos.has(treeMemo)) treeMemos.set(treeMemo, createTexClosureMemo())
  return { ...options, memo: treeMemos.get(treeMemo) }
}

const jobs = {
  diskSourceMembers: args => computeDiskSourceMembers(args),
  texClosure: ([mainFile, sourceDir, options = {}]) => scanTexDependencyClosure(mainFile, sourceDir, withMemo(options)),
  documentClosure: ([candidate, tree, options = {}]) => documentClosure(candidate, tree, withMemo(options)),
  markdownClosure: args => scanMarkdownDependencyClosure(...args),
  forgetTreeMemo: treeMemo => { treeMemos.delete(treeMemo) },
}

parentPort.on('message', async ({ id, job, args }) => {
  try {
    if (!jobs[job]) throw new Error(`the closure walk worker has no job named ${job}`)
    parentPort.postMessage({ id, result: await jobs[job](args) })
  } catch (error) {
    parentPort.postMessage({ id, error: { message: String(error?.message || error), stack: error?.stack || null } })
  }
})
