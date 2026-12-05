// The disk members a checkout's document roots reach: what a settle captures
// and what the watcher watches (git-project-sync's diskSourceMembers).
//
// The walk is synchronous file-system work over the whole closure (TeX and
// Lean companions, Markdown and Quarto inputs), and run on the daemon's main
// thread it froze everything: measured on the Mini 2026-11-30, one walk held
// the event loop 177.7 s (readFileUtf8, realpath, lstat, maskLean,
// leanImportFiles, diskMemberPaths), every awake agent's liveness flapped
// awake->dying, the broker went 178 s without publishing, and a SIGTERM
// waited it out. So the walk runs in a worker thread (walkDiskSourceMembers
// below); computeDiskSourceMembers is the same walk, unchanged.
//
// The settle's projection (git-project-sync's filteredProjectCommit) walks the
// same TeX closure again, over the settled tree it extracted, and blocked the
// loop 13 s per settle on the Mini (2026-11-30). It runs in the same worker
// (walkTexDependencyClosure below), as do its Markdown walks
// (walkMarkdownDependencyClosure). Every TeX root of a settle reads the same
// Lean companions under checks/, so the closures over one extracted tree share
// what they learned about it (settledTreeWalks).
import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { createTexClosureMemo, scanTexDependencyClosure, isLeanReadingFile } from '../shared/tex-deps.mjs'
import { diskMemberPaths, scanMarkdownDependencyClosure } from '../shared/markdown-deps.mjs'
import { documentRootsIn } from '../shared/document-roots.mjs'
import { scanQuartoConfigInputs } from '../shared/qmd-doc-closure.mjs'
import { deriveCourseBookSpec } from '../shared/course-book-spec.mjs'
import { qmdChunkSourcedFiles, qmdDeckRenderRoots } from '../shared/qmd-deck-roots.mjs'
import { bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from '../shared/quarto-project-config.mjs'
import { readClosureConfig } from '../shared/closure-config.mjs'

export const isBookLevelPath = file => file === '_quarto.yml' || /^(?:bin|shared|_extensions)(?:\/|$)/.test(file)

// What the settle means by a document: git-project-sync's candidate rule, the
// keep-scanning rule inside documentClosure, and the dropped-document report
// all ask the same question, so they ask it in one place.
export const DOCUMENT_FILE = /\.(?:tex|md|qmd)$/i

// A root's closure over a tree: each document it reaches is walked in turn, a
// TeX document by the TeX walk (its companions attach only for a TeX root) and
// any other by the Markdown walk; `markdownOnly` walks every one as Markdown.
export function documentClosure(candidate, tree, { documentRoots = [candidate], markdownOnly = false, memo = createTexClosureMemo() } = {}) {
  const files = new Set()
  const pending = [candidate]
  const scanned = new Set()
  const missing = []
  while (pending.length) {
    const document = pending.shift()
    if (scanned.has(document)) continue
    scanned.add(document)
    const closure = !markdownOnly && /\.tex$/i.test(document)
      ? scanTexDependencyClosure(document, tree, {
          documentRoots,
          companionRoot: /\.tex$/i.test(candidate) ? candidate : document,
          memo,
        })
      : scanMarkdownDependencyClosure(document, tree)
    for (const file of closure.files) {
      files.add(file)
      if (DOCUMENT_FILE.test(file) && !scanned.has(file)) pending.push(file)
    }
    missing.push(...closure.missing)
  }
  return { files: [...files], missing }
}

/**
 * `tracked` is the checkout's tracked file list, read by the caller with git
 * when it is needed (an undeclared checkout with a checks directory).
 */
export async function computeDiskSourceMembers({ sourceDir, configuredRoots, tracked = [] }) {
  const captureFiles = new Set()
  const watchFiles = new Set()
  let roots = configuredRoots.filter(file => /\.(?:tex|md|markdown|qmd)$/i.test(file))
  // Undeclared documents keep their ordinary branch-derived membership.
  // A new checks directory needs the same graph to find its TeX owners
  // before Git knows the companion. Only its Lean inputs extend capture.
  if (!configuredRoots.length && fs.existsSync(path.join(sourceDir, 'checks'))) {
    const realRoot = fs.realpathSync.native(sourceDir)
    const discovered = await documentRootsIn(tracked, file => diskMemberPaths(file, realRoot)
      ? fs.promises.readFile(path.join(realRoot, file), 'utf8') : null)
    roots = discovered.map(root => root.path).filter(file => /\.tex$/i.test(file))
  }
  if (!roots.length) return { captureFiles: [], watchFiles: [], warnings: [] }
  const closureConfig = readClosureConfig(sourceDir)
  const config = findQuartoProjectConfigSync(sourceDir, { eligible: isAnyProjectConfig, fallback: true })
  const manifestItems = config ? bookRootsFrom(config.parsed) : []
  // One walk reads each companion once, whichever roots attach it.
  const memo = createTexClosureMemo()
  const warnings = []
  for (const root of roots) {
    if (/\.tex$/i.test(root)) {
      const closure = scanTexDependencyClosure(root, sourceDir, { exclude: closureConfig.excludes, documentRoots: roots, memo })
      const realRoot = fs.realpathSync.native(sourceDir)
      const excluded = rel => closureConfig.excludes.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`))
      for (const file of closure.files) {
        if (!configuredRoots.length && !isLeanReadingFile(file)) continue
        for (const member of diskMemberPaths(file, realRoot, excluded) || []) {
          if (!isBookLevelPath(member)) captureFiles.add(member)
          watchFiles.add(member)
        }
      }
      continue
    }
    const closure = scanMarkdownDependencyClosure(root, sourceDir, {
      diskCapture: true,
      exclude: [...closureConfig.excludes, ...manifestItems.filter(item => item !== root)],
    })
    for (const file of closure.captureFiles) if (!isBookLevelPath(file)) captureFiles.add(file)
    for (const file of closure.watchFiles) watchFiles.add(file)
    if (/\.qmd$/i.test(root)) {
      // Configuration names build inputs even when the document never
      // mentions them. Capture these in the full build tree; the filtered
      // revision's book-owned membership rules remain in filteredProjectCommit.
      const inputs = scanQuartoConfigInputs(sourceDir, root, { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles })
      warnings.push(...inputs.warnings)
      const realRoot = fs.realpathSync.native(sourceDir)
      for (const file of inputs.files) {
        for (const member of diskMemberPaths(file, realRoot) || []) {
          captureFiles.add(member)
          watchFiles.add(member)
        }
      }
      for (const item of inputs.missing) {
        if (item.path && !item.path.includes('*')) {
          for (const member of diskMemberPaths(item.path, realRoot) || []) watchFiles.add(member)
        }
      }
    }
  }
  return { captureFiles: [...captureFiles], watchFiles: [...watchFiles], warnings }
}

// One persistent worker, started on first use. It keeps the daemon alive only
// while a walk is in flight. A worker that fails rejects every walk it held,
// with what it said, and the next walk starts a new one.
let worker = null
let nextId = 0
const pending = new Map()

function walker() {
  if (worker) return worker
  const current = new Worker(new URL('./disk-source-members.worker.mjs', import.meta.url))
  current.unref()
  const failAll = error => {
    if (worker === current) worker = null
    const held = [...pending.values()]
    pending.clear()
    for (const walk of held) walk.reject(error)
  }
  current.on('message', ({ id, result, error }) => {
    const walk = pending.get(id)
    if (!walk) return
    pending.delete(id)
    if (!pending.size) current.unref()
    if (error) walk.reject(Object.assign(new Error(error.message), { stack: error.stack }))
    else walk.resolve(result)
  })
  current.on('error', error => failAll(error))
  current.on('exit', code => failAll(new Error(`the closure walk worker exited (code ${code}) with ${pending.size} walk(s) in flight`)))
  worker = current
  return current
}

function inWorker(job, args) {
  const current = walker()
  const id = ++nextId
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    current.ref()
    current.postMessage({ id, job, args })
  })
}

export const walkDiskSourceMembers = args => inWorker('diskSourceMembers', args)

// scanTexDependencyClosure(mainFile, sourceDir, options), off the main thread.
// `onCompanions` is a callback and cannot cross to the worker; callers that
// need it scan inline.
export function walkTexDependencyClosure(mainFile, sourceDir, options = {}) {
  if (options.onCompanions) throw new Error('walkTexDependencyClosure cannot carry onCompanions to its worker')
  return inWorker('texClosure', [mainFile, sourceDir, options])
}

// scanMarkdownDependencyClosure(mainFile, sourceDir, options), off the main thread.
export const walkMarkdownDependencyClosure = (mainFile, sourceDir, options = {}) =>
  inWorker('markdownClosure', [mainFile, sourceDir, options])

// The closures over one tree that its caller extracted and leaves unchanged
// until it deletes it: they share one memo in the worker, so a companion is
// read, parsed and resolved once for all of them. close() drops the memo; call
// it before deleting the tree.
let nextTreeMemo = 0
export function settledTreeWalks(tree) {
  const treeMemo = String(++nextTreeMemo)
  return {
    tex: (mainFile, options = {}) => walkTexDependencyClosure(mainFile, tree, { ...options, treeMemo }),
    document: (candidate, options = {}) => inWorker('documentClosure', [candidate, tree, { ...options, treeMemo }]),
    // A worker that has exited since took the memo with it.
    close: () => worker ? inWorker('forgetTreeMemo', treeMemo) : undefined,
  }
}
