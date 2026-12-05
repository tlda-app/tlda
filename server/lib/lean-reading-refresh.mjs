import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { parseClosureConfig } from '../../shared/closure-config.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { diskMemberPaths } from '../../shared/markdown-deps.mjs'
import { isCompanionPath, leanImportFiles, symbolicCompanionAssociations, symbolicPaperSources } from '../../shared/tex-deps.mjs'
import { texRenderRoots } from './build-runner.mjs'
import { readingBlocksFor, readingIndex } from './lean-reading.mjs'
import { leanCheckRecordPath } from '../../shared/lean-check-record.mjs'
import { shouldBuildOnPush } from './build-decision.mjs'

// Whether `gitDir` holds `commit`. An executor's revision git is shallow
// (executor-revision-fetch.mjs): it holds the commits a build names, and a
// reading map can name an older build tree than those.
const hasCommit = (gitDir, commit) => new Promise(resolve =>
  execFile('git', ['--git-dir', gitDir, 'cat-file', '-e', `${commit}^{commit}`], error => resolve(!error)))

// A companion's check record is part of its reading: a new record changes the
// status the page shows, though no Lean or TeX byte changed.
const isCheckRecord = file => file.endsWith('.lean-check.json')
export const candidateReadingChange = file => file === '.closure' || file.endsWith('.lean') || isCheckRecord(file)

function regularFiles(entries) {
  return new Map(entries.filter(e => /^100(644|755)$/.test(e.mode)).map(e => [e.path, e.sha256]))
}

async function admittedLean(git, revision, input, frozen) {
  if (!revision) return new Map()
  const accepted = revision === input ? frozen : await git.readManifest(revision)
  const regular = regularFiles(accepted.filter(e => e.path.endsWith('.lean') || isCheckRecord(e.path)))
  return new Map(frozen.filter(e => regular.get(e.path) === e.sha256 && /^100(644|755)$/.test(e.mode))
    .map(e => [e.path, e.sha256]))
}

// Resolve only names consulted by the TeX owner walk. A link target is a
// blob too. Resolve its components before a following "..", as on disk.
function snapshotPaper(files, text) {
  const entries = new Map(files.map(e => [e.path, e]))
  const directories = new Set([''])
  for (const filename of entries.keys()) {
    for (let dir = dirname(filename); dir !== '.' && !directories.has(dir); dir = dirname(dir)) directories.add(dir)
  }
  const file = (relative, excluded = () => false) => {
    if (relative.startsWith('/')) return null
    const parts = [], rest = relative.split('/')
    let links = 0
    while (rest.length) {
      const component = rest.shift()
      if (!component || component === '.') continue
      if (component === '..') {
        if (!parts.length) return null
        parts.pop()
        continue
      }
      parts.push(component)
      const path = parts.join('/')
      if (excluded(path)) return null
      const entry = entries.get(path)
      if (entry?.mode === '120000') {
        const target = text(entry)
        if (!target || target.startsWith('/') || ++links > 40) return null
        parts.pop()
        rest.unshift(...target.split('/'))
      } else if (!directories.has(path) && (!entry || rest.length)) {
        const leaf = posix.join(path, ...rest)
        return leaf === '..' || leaf.startsWith('../') || excluded(leaf) ? null : undefined
      }
    }
    const entry = entries.get(parts.join('/'))
    return entry && /^100(644|755)$/.test(entry.mode) ? entry : null
  }
  return { file, read: path => text(file(path)) }
}

// Both versions use the ordinary target and association rules. The worker
// already staged the new build tree. Old or deleted blobs are fetched in
// batches only when reached. Nothing here checks out either revision.
async function membership(project, git, version, files, admitted, staged, source, contents, associations) {
  const candidates = [...admitted.keys()].filter(isCompanionPath)
  if (!candidates.length) return new Map()
  const needed = new Map()
  const text = entry => {
    if (!entry) return ''
    const { path, sha256: blob } = entry
    if (!contents.has(blob)) {
      if (staged.get(path) === blob) contents.set(blob, readFileSync(join(source, path), 'utf8'))
      else { needed.set(path, blob); return '' }
    }
    return contents.get(blob)
  }
  const tree = snapshotPaper(files, text)
  // A missing old blob temporarily contributes no edges. Repeat after that
  // frontier arrives. Only the pass with all consulted bytes can decide.
  for (;;) {
    const members = new Map()
    associations?.clear()
    const closure = tree.file('.closure')
    // A confined absent declaration uses the ordinary empty config. An
    // unconfined link or non-file cannot authorize any companions.
    if (closure !== null) {
      const { excludes } = parseClosureConfig(text(closure))
      const roots = texRenderRoots(project, source, tree)
      for (const root of roots) {
        const { reached, siblings, excluded } = symbolicPaperSources(source, root, roots, excludes, undefined, tree)
        const companions = candidates.filter(path => tree.file(path, excluded))
          .map(file => ({ file, content: text({ path: file, sha256: admitted.get(file) }) }))
        if (!companions.length) continue
        const owners = symbolicCompanionAssociations(reached, companions, { mainFile: root, siblings: siblings() })
        const records = new Map()
        for (const path of new Set(owners.map(owner => owner.path))) {
          const recordPath = leanCheckRecordPath(path), blob = admitted.get(recordPath)
          if (!blob || !tree.file(recordPath, excluded)) continue
          members.set(root + '\0' + recordPath, blob)
          // Only the new reading reads a record's text; membership compares blobs.
          if (associations) records.set(path, text({ path: recordPath, sha256: blob }))
        }
        if (owners.length) associations?.set(root, { sources: reached, companions, associations: owners, records })
        const pending = owners.map(owner => owner.path)
        while (pending.length) {
          const path = pending.pop(), key = root + '\0' + path, blob = admitted.get(path)
          if (!blob || members.has(key) || !tree.file(path, excluded)) continue
          members.set(key, blob)
          pending.push(...leanImportFiles(path, text({ path, sha256: blob }),
            { exists: file => Boolean(tree.file(file, excluded)), read: file => tree.read(file) }))
        }
      }
    }
    if (!needed.size) return members
    const records = await git.readRevisionFiles(version, needed.keys())
    for (const [path, blob] of needed) {
      const bytes = records.get(path)
      if (!bytes) throw new Error(`Missing source blob ${version}:${path}`)
      contents.set(blob, bytes.toString('utf8'))
    }
    needed.clear()
  }
}

export async function changedReadings(project, msg, git, relevance, instance) {
  const input = msg.buildTree
  const source = realpathSync.native(instance.source)
  const staged = regularFiles(instance.files), contents = new Map()
  const after = await admittedLean(git, msg.sourceRevision, input, instance.files)
  const associations = new Map()
  const next = await membership(project, git, input, instance.files, after, staged, source, contents, associations)
  const previous = relevance.scopeHead
  if (!previous) return next.size ? associations : null
  const oldInput = parseBuildTreeTrailer((await git.readCommitMeta(previous)).message) || previous
  const oldFiles = oldInput === input ? instance.files : await git.readManifest(oldInput)
  const before = await admittedLean(git, previous, oldInput, oldFiles)
  for (const [key, blob] of next) {
    if (before.get(key.slice(key.indexOf('\0') + 1)) !== blob) return associations
  }
  const prior = await membership(project, git, oldInput, oldFiles, before, staged, source, contents)
  return prior.size !== next.size || [...prior].some(([key, sha]) => next.get(key) !== sha) ? associations : null
}

// Work exclusively in the worker's staged output. Any missing provenance or
// changed paper input hands the job back to the ordinary TeX builder.
export async function refreshReadingMaps(project, msg, git, dir, successfulBuildHead, associations) {
  if (!/^[a-f0-9]{40}$/.test(msg.buildTree)) return false
  const source = join(dir, 'source'), output = join(dir, 'output')
  const roots = texRenderRoots(project, source)
  const prepared = []
  const mirrors = []
  const inputs = new Set()
  let retained
  let retainedInput
  for (const root of roots) {
    const target = basename(root, '.tex')
    const file = join(output, target + '-source-map.json'), dvi = join(output, target + '.dvi')
    if (!existsSync(file) || !existsSync(dvi)) return false
    const { leanReading: prior, ...map } = JSON.parse(readFileSync(file, 'utf8'))
    mirrors.push({ root, target })
    const blocks = associations.has(root) ? readingBlocksFor(associations.get(root)) : []
    const geometry = map.geometry || prior
    if (!blocks.length && !prior) {
      if (geometry?.project === msg.name && geometry.root === root && geometry.target === target) inputs.add(geometry.input)
      else {
        // A sibling without a reading has the ordinary renderer's target
        // manifest. Retain it only under the successful build's named input.
        retained ??= JSON.parse(readFileSync(join(output, 'relevant-files.json'), 'utf8')).targets || []
        if (!retained.some(t => t.mainFile === root && t.texBase === target) || !successfulBuildHead) return false
        retainedInput ??= parseBuildTreeTrailer((await git.readCommitMeta(successfulBuildHead)).message)
        inputs.add(retainedInput)
      }
      continue
    }
    if (!geometry || geometry.project !== msg.name || geometry.root !== root || geometry.target !== target
      || !/^[a-f0-9]{40}$/.test(geometry.input) || !map.labels || !map.pages
      || createHash('sha256').update(readFileSync(dvi)).digest('hex') !== geometry.dvi) return false
    inputs.add(geometry.input)
    const identity = { project: msg.name, root, target, input: msg.buildTree, revision: msg.sourceRevision, sourceRevision: msg.sourceRevision }
    const reading = readingIndex(identity, blocks, map.labels, (path, line) =>
      Object.entries(map.pages).flatMap(([page, rows]) => rows.filter(r => r.file === path && r.line === line)
        .map(r => ({ page: Number(page), y: r.y }))), dvi, { dvi: geometry.dvi, keepEmpty: true })
    // Older maps with a reading already contain the producing DVI and input.
    map.geometry ??= { project: msg.name, root, target, input: geometry.input, revision: geometry.revision, dvi: geometry.dvi }
    prepared.push({ file, root, target, pages: new Set([...Object.keys(prior?.pages || {}), ...Object.keys(reading?.pages || {})]),
      map: { ...(reading && { leanReading: reading }), ...map } })
  }
  for (const input of inputs) {
    if (!/^[a-f0-9]{40}$/.test(input)) return false
    // A map whose producing input is not in this git cannot be authenticated
    // against this build, like a cold executor's: the paper renders in full.
    if (!await hasCommit(git.gitDir, input)) return false
    const diff = await git.diffRevisions(input, msg.buildTree)
    const changed = [...diff.changed, ...diff.deleted]
    if (changed.some(path => !candidateReadingChange(path)) || (changed.length && shouldBuildOnPush(project, msg.name, {
      changedFiles: changed, anyChanged: true,
    }).reason !== 'outside-tree')) return false
  }
  for (const item of mirrors) {
    // Restore the source-side render mirrors from the same seeded output.
    for (const extension of ['.synctex.gz', '.bbl']) {
      const artifact = item.target + extension
      const relative = join(dirname(item.root), artifact)
      const mirror = join(source, relative), produced = join(output, artifact)
      if (lstatSync(produced, { throwIfNoEntry: false })?.isFile() && !lstatSync(mirror, { throwIfNoEntry: false })
        && diskMemberPaths(relative, realpathSync.native(source))) copyFileSync(produced, mirror, constants.COPYFILE_EXCL)
    }
  }
  for (const item of prepared) {
    writeFileSync(item.file, JSON.stringify(item.map))
    for (const page of item.pages) {
      if (/^[1-9]\d*$/.test(page)) rmSync(join(output, item.target + '-page-' + page + '.svg'), { force: true })
    }
  }
  return true
}
