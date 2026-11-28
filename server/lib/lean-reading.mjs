// Optional reader metadata lives in the target map that produced the page.
// The source card reads the immutable Git blob on demand.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync, createReadStream, readdirSync, readFileSync, statSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { scanTexDependencyClosure } from '../../shared/tex-deps.mjs'
import { parseSymbolicBlocks, readingsInHeader, texReadingScopes, matchReadingQuotes } from '../../shared/symbolic-reading.mjs'
import { leanBlockDeclaration, leanCheckRecordPath, leanCheckStatus, parseLeanCheckRecord } from '../../shared/lean-check-record.mjs'

const commit = /^[a-f0-9]{40}$/
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

const git = promisify(execFile)

// Ask about exactly the discovered author paths in the accepted projection.
// A tracked file may exist in the fuller render input despite being excluded.
async function regularBlobs(repoDir, revision, paths) {
  const { stdout } = await git('git', ['--literal-pathspecs', 'ls-tree', '-rz', revision, '--', ...paths],
    { cwd: repoDir, maxBuffer: 8 * 1024 * 1024 })
  return new Map(stdout.split('\0').flatMap(record => {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(record)
    return match ? [[match[2], match[1]]] : []
  }))
}

export async function acceptedReadingFiles(repoDir, revision, paths, input = revision, inputRepo = repoDir) {
  if (!commit.test(revision) || !commit.test(input) || !paths.length) return new Set()
  const accepted = await regularBlobs(repoDir, revision, paths)
  if (input === revision) return new Set(accepted.keys())
  const frozen = await regularBlobs(inputRepo, input, paths)
  return new Set([...accepted].filter(([path, blob]) => frozen.get(path) === blob).map(([path]) => path))
}

// `records` maps a companion path to the text of its Lean check record
// (`<companion>.lean-check.json`), when the accepted tree holds one. Each block
// carries the status of its endpoint under `check`; a malformed record checks
// nothing and is reported as the block's error.
export function readingBlocksFor({ sources, companions, associations, records = new Map() }) {
  const blocks = []
  const scopes = new Map()
  for (const companion of companions) {
    const owned = associations.filter(a => a.path === companion.file)
    if (!owned.length) continue
    const sha256 = digest(companion.content)
    const recordText = records.get(companion.file)
    const parsed = recordText === undefined ? null : parseLeanCheckRecord(recordText)
    for (const block of parseSymbolicBlocks(companion.content).flatMap(readingsInHeader)) {
      // The header as written may qualify its label with a target; the
      // reading carries the TeX label the paper defines.
      const owner = owned.find(a => (a.written ?? a.label) === block.label)
      if (!owner) continue
      const { file, label } = owner
      if (!scopes.has(file)) {
        const content = sources.find(s => s.file === file).content
        scopes.set(file, { scope: texReadingScopes(content), paperSha256: digest(content) })
      }
      const { scope, paperSha256 } = scopes.get(file)
      const definition = scope.labels.find(l => l.label === label)
      if (!definition) continue
      const match = matchReadingQuotes(scope.text, definition.ranges, block.quotes)
      // The check record and the author's mappings name the block by its
      // header as written; the reading carries the TeX label.
      const declaration = leanBlockDeclaration(companion.content, block)
      const check = parsed?.error
        ? { ...leanCheckStatus({ label: block.label, part: block.part, currentSha256: sha256, declaration, uses: block.uses }), error: `${leanCheckRecordPath(companion.file)}: ${parsed.error}` }
        : leanCheckStatus({ record: parsed?.record, label: block.label, part: block.part, currentSha256: sha256, declaration, uses: block.uses })
      blocks.push({ path: companion.file, sha256, label, part: block.part,
        startLine: block.startLine, endLine: block.endLine, file, paperSha256, definitionLine: definition.line,
        passageLine: match.quotes[0]?.sourceLine,
        status: match.status === 'differs' && !match.quotes.some(q => q.sourceLine) ? 'unplaced' : match.status,
        check })
    }
  }
  return blocks
}

// `refusals` receives each accepted block whose bare label another TeX root
// also defines (shared/tex-deps.mjs symbolicCompanionReadings).
export async function collectReadingBlocks(source, root, documentRoots, readAccepted, refusals = []) {
  let association = null
  if (!readAccepted || !existsSync(join(source, 'checks'))) return []
  scanTexDependencyClosure(root, source, { documentRoots, onCompanions: found => { association = found } })
  const refused = association?.refusals || []
  if (!association || (!readingBlocksFor(association).length && !refused.length)) return []
  const paths = [...new Set(association.companions.map(companion => companion.file))]
  // A check record is read only from the accepted tree, like its companion.
  const admitted = await readAccepted([...paths, ...paths.map(leanCheckRecordPath)])
  refusals.push(...refused.filter(refusal => admitted.has(refusal.path)))
  const records = new Map(paths.filter(path => admitted.has(leanCheckRecordPath(path)) && existsSync(join(source, leanCheckRecordPath(path))))
    .map(path => [path, readFileSync(join(source, leanCheckRecordPath(path)), 'utf8')]))
  return readingBlocksFor({ ...association, records }).filter(block => admitted.has(block.path))
}

// One document warning per refused block, in the build card's form.
export function leanReadingRefusalWarnings(refusals) {
  const seen = new Set()
  return refusals.flatMap(({ path, line, label, targets, sameName = [] }) => {
    const key = `${path}:${line}`
    if (seen.has(key)) return []
    seen.add(key)
    const message = sameName.length
      ? `${key}: WARN: \\ref{${label}} is refused: ${sameName.map(group => `${group.roots.join(' and ')} share the target name ${group.target}`).join('; ')}, so no \\ref{<target>/...} can choose between them; rename one of those roots`
      : `${key}: WARN: \\ref{${label}} is refused: it is defined in more than one TeX target (${targets.join(', ')}); write \\ref{<target>/${label}}, e.g. \\ref{${targets[0]}/${label}}, to choose one`
    return [{ message,
      file: path, line, category: 'lean-reading' }]
  })
}

export function readingIndex(identity, blocks, labels, positions, dviPath, { dvi, keepEmpty = false } = {}) {
  if (!blocks.length || !commit.test(identity.revision) || !commit.test(identity.input)) return null
  const pages = {}
  for (const block of blocks) {
    const headings = labels.filter(label => label.label === block.label)
    if (headings.length !== 1) continue
    const heading = headings[0]
    const linePoint = line => {
      const hits = positions(block.file, line)
      return hits.length === 1 && Number.isFinite(hits[0].y) ? hits[0] : null
    }
    const passage = block.passageLine && linePoint(block.passageLine)
    const headingPoint = Number.isFinite(heading.yTop) ? { page: heading.page, y: heading.yTop } : linePoint(block.definitionLine)
    const point = passage || (headingPoint?.page === heading.page ? headingPoint : null)
      || (heading.anchor ? { page: heading.page, y: null } : null)
    if (!point || !Number.isSafeInteger(point.page) || point.page < 1) continue
    const entry = { ...block, anchor: heading.anchor, y: point.y, paperLine: passage ? block.passageLine : block.definitionLine }
    ;(pages[point.page] ??= []).push(entry)
  }
  if (!keepEmpty && !Object.keys(pages).length) return null
  return { ...identity, dvi: dvi ?? digest(readFileSync(dviPath)), pages }
}

export function currentReadingIndex(ctx, labels, pages, synctexPath) {
  const { name: project, mainFile: root, texBase: target, readingInput: input, sourceRevision: revision, readingBlocks: blocks } = ctx
  if (!commit.test(input) || !commit.test(revision)) return null
  if (!blocks?.length) return null
  // loadSynctex may select a source-side mirror. Only accept the positions
  // when it read the SyncTeX bytes emitted by this target's TeX pass.
  const produced = join(ctx.buildDir, target + '.synctex.gz')
  if (!synctexPath || !existsSync(produced) || !readFileSync(produced).equals(readFileSync(synctexPath))) return null
  return readingIndex({ project, root, target, input, revision, sourceRevision: revision }, blocks, labels, (file, line) =>
    Object.entries(pages).flatMap(([page, rows]) => rows.filter(r => r.file === file && r.line === line).map(r => ({ page: Number(page), y: r.y }))),
    join(ctx.buildDir, target + '.dvi'), { keepEmpty: true })
}

// Read only the marker for ordinary papers. File identities straddling a
// publish invalidate the optional link; rendering still uses its normal path.
const marker = '{"leanReading":'
const stamp = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
const fileId = path => stamp(statSync(path, { bigint: true }))
// Keep only the reading portion of recently used target maps. Version and DVI
// changes must invalidate it even when the target URL stays the same.
const targetMaps = new Map()
export async function pageReading(ctx, target, page) {
  const path = join(ctx.outDir, ctx.version ? target + '.meta.json' : target + '-source-map.json')
  if (!existsSync(path)) return null
  let cached = targetMaps.get(path)
  if (!cached || cached.id !== fileId(path)) {
    const fd = await open(path, 'r')
    try {
      const id = stamp(await fd.stat({ bigint: true }))
      const prefix = Buffer.alloc(marker.length)
      if ((await fd.read(prefix, 0, prefix.length, 0)).bytesRead !== prefix.length || prefix.toString() !== marker) return null
      const index = JSON.parse(await fd.readFile('utf8')).leanReading
      if (!index || !commit.test(index.input) || !commit.test(index.revision)) return null
      cached = { id, index }
      if (targetMaps.size >= 8) targetMaps.delete(targetMaps.keys().next().value)
      targetMaps.set(path, cached)
    } finally { await fd.close() }
  }
  const { index, id } = cached
  const entries = index.pages?.[page]
  if (!entries?.length || index.project !== ctx.name || index.target !== target) return null
  if (ctx.version && !index.revision.startsWith(ctx.version)) return null
  const dvi = join(ctx.outDir, target + '.dvi')
  const before = fileId(dvi)
  if (cached.dviId !== before) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(dvi)) hash.update(chunk)
    if (index.dvi !== hash.digest('hex') || before !== fileId(dvi)) return null
    cached.dviId = before
  }
  const { pages, ...identity } = index
  return { metadata: { ...identity, page, entries }, valid: () => before === fileId(dvi) && id === fileId(path) }
}

export function stampReadingPage(file, reading) {
  if (!reading || !reading.valid()) return
  const svg = readFileSync(file, 'utf8')
  if (svg.includes('id="tlda-lean-reading"') || !/<svg\b[^>]*>/.test(svg)) return
  const json = JSON.stringify(reading.metadata).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const tmp = file + '.reading'
  try {
    writeFileSync(tmp, svg.replace(/<svg\b[^>]*>/, tag => tag + '<metadata id="tlda-lean-reading">' + json + '</metadata>'))
    if (reading.valid()) renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

export function historicalReadingIndex(identity, blocks, labels, points, dvi) {
  return readingIndex(identity, blocks, labels, (file, line) =>
    points[JSON.stringify([file, line])] || [], dvi)
}

// A cited Lean file whose quotation the build could not match to the paper:
// one build warning per citation, in the form the build card shows
// (`<file>:<line>: WARN: ...`). Read from the source maps this build wrote.
export function leanReadingWarnings(outDir) {
  const warnings = []
  let files = []
  try { files = readdirSync(outDir).filter(file => file.endsWith('-source-map.json')).sort() } catch { return warnings }
  for (const file of files) {
    let reading
    try { reading = JSON.parse(readFileSync(join(outDir, file), 'utf8')).leanReading } catch { continue }
    for (const [page, entries] of Object.entries(reading?.pages || {})) {
      for (const entry of entries) {
        const problem = entry.status === 'differs' ? 'differs from the paper' : entry.status === 'unplaced' ? 'could not be found in the paper' : null
        if (!problem) continue
        warnings.push({ message: `${entry.path}:${entry.startLine}: WARN: the quotation for \\ref{${entry.label}} ${entry.part || ''} ${problem} (page ${page})`.replace(/ +/g, ' '),
          file: entry.path, line: entry.startLine, category: 'lean-reading' })
      }
    }
  }
  return warnings
}
