import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { diskMemberPaths } from '../../shared/markdown-deps.mjs'
import { symbolicMembers } from '../../shared/tex-deps.mjs'
import { extractHistoricalTree } from './shadow-repo.mjs'
import { texRenderRoots } from './build-runner.mjs'
import { acceptedReadingFiles, collectReadingBlocks, readingIndex } from './lean-reading.mjs'
import { shouldBuildOnPush } from './build-decision.mjs'

const candidate = file => file === '.closure' || file.endsWith('.lean')

async function membership(project, name, git, revision, input) {
  const members = new Map()
  if (!revision) return members
  const manifest = await git.readManifest(revision)
  const regular = new Map(manifest.filter(e => /^100(644|755)$/.test(e.mode)).map(e => [e.path, e.sha256]))
  if (![...regular.keys()].some(path => path.startsWith('checks/') && path.endsWith('.lean'))) return members
  const tree = input || parseBuildTreeTrailer((await git.readCommitMeta(revision)).message) || revision
  const frozen = tree === revision ? manifest : await git.readManifest(tree)
  const leanFiles = new Set(frozen.filter(entry => entry.path.endsWith('.lean') && /^100(644|755)$/.test(entry.mode)
    && regular.get(entry.path) === entry.sha256).map(entry => entry.path))
  if (!leanFiles.size) return members
  const dir = await extractHistoricalTree(name, git.gitDir, tree)
  try {
    if (!diskMemberPaths(project.mainFile || 'main.tex', realpathSync.native(dir))) return members
    const roots = texRenderRoots(project, dir)
    for (const root of roots) {
      for (const path of symbolicMembers(dir, root, roots, leanFiles)) {
        if (regular.has(path)) members.set(root + '\0' + path, regular.get(path))
      }
    }
    return members
  } finally { await rm(dir, { recursive: true, force: true }) }
}

export async function readingMembershipChanged(project, msg, git, previous, changed) {
  if (!changed.some(candidate)) return false
  const before = await membership(project, msg.name, git, previous)
  const after = await membership(project, msg.name, git, msg.sourceRevision, msg.buildTree)
  return before.size !== after.size || [...after].some(([key, blob]) => before.get(key) !== blob)
}

// Work exclusively in the worker's staged output. Any missing provenance or
// changed paper input hands the job back to the ordinary TeX builder.
export async function refreshReadingMaps(project, msg, git, dir) {
  if (!/^[a-f0-9]{40}$/.test(msg.buildTree)) return false
  const source = join(dir, 'source'), output = join(dir, 'output')
  const roots = texRenderRoots(project, source)
  const prepared = []
  const verifiedInputs = new Set()
  for (const root of roots) {
    const target = basename(root, '.tex')
    const file = join(output, target + '-source-map.json'), dvi = join(output, target + '.dvi')
    if (!existsSync(file) || !existsSync(dvi)) return false
    const { leanReading: prior, ...map } = JSON.parse(readFileSync(file, 'utf8'))
    const geometry = map.geometry || prior
    if (!geometry || geometry.project !== msg.name || geometry.root !== root || geometry.target !== target
      || !/^[a-f0-9]{40}$/.test(geometry.input) || !map.labels || !map.pages
      || createHash('sha256').update(readFileSync(dvi)).digest('hex') !== geometry.dvi) return false
    if (!verifiedInputs.has(geometry.input)) {
      const diff = await git.diffRevisions(geometry.input, msg.buildTree)
      const changed = [...diff.changed, ...diff.deleted]
      if (changed.some(path => !candidate(path)) || (changed.length && shouldBuildOnPush(project, msg.name, {
        changedFiles: changed, anyChanged: true,
      }).reason !== 'outside-tree')) return false
      verifiedInputs.add(geometry.input)
    }
    const blocks = await collectReadingBlocks(source, root, roots,
      paths => acceptedReadingFiles(git.gitDir, msg.sourceRevision, paths, msg.buildTree))
    const identity = { project: msg.name, root, target, input: msg.buildTree, revision: msg.sourceRevision, sourceRevision: msg.sourceRevision }
    const reading = readingIndex(identity, blocks, map.labels, (path, line) =>
      Object.entries(map.pages).flatMap(([page, rows]) => rows.filter(r => r.file === path && r.line === line)
        .map(r => ({ page: Number(page), y: r.y }))), dvi)
    // Older maps with a reading already contain the producing DVI and input.
    map.geometry ??= { project: msg.name, root, target, input: geometry.input, revision: geometry.revision, dvi: geometry.dvi }
    prepared.push({ file, root, target, pages: new Set([...Object.keys(prior?.pages || {}), ...Object.keys(reading?.pages || {})]),
      map: { ...(reading && { leanReading: reading }), ...map } })
  }
  for (const item of prepared) {
    // Restore the source-side render mirrors from the same seeded output.
    for (const extension of ['.synctex.gz', '.bbl']) {
      const artifact = item.target + extension
      const relative = join(dirname(item.root), artifact)
      const mirror = join(source, relative), produced = join(output, artifact)
      if (lstatSync(produced, { throwIfNoEntry: false })?.isFile() && !lstatSync(mirror, { throwIfNoEntry: false })
        && diskMemberPaths(relative, realpathSync.native(source))) copyFileSync(produced, mirror, constants.COPYFILE_EXCL)
    }
    writeFileSync(item.file, JSON.stringify(item.map))
    for (const page of item.pages) {
      if (/^[1-9]\d*$/.test(page)) rmSync(join(output, item.target + '-page-' + page + '.svg'), { force: true })
    }
  }
  return true
}
