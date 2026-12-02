// The paper beside its Lean (shared/paper-lean-correspondence.mjs), written
// once per attributed build as `<primary>-paper-lean.json` in the project's
// output. The TeX is the render input the build just compiled; the Lean
// companions and their check records are read only from the accepted tree,
// as the paper's Lean readings are.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { paperLeanCorrespondence } from '../../shared/paper-lean-correspondence.mjs'
import { isCompanionPath } from '../../shared/tex-deps.mjs'
import { leanCheckRecordPath } from '../../shared/lean-check-record.mjs'

export const paperLeanFile = primary => `${basename(primary, '.tex')}-paper-lean.json`

function companionPaths(srcDir) {
  const root = join(srcDir, 'checks')
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(srcDir, join(entry.parentPath ?? entry.path, entry.name)).split('\\').join('/'))
    .filter(isCompanionPath)
    .sort()
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

/** Where each row's statement is drawn: its page and the label's vertical
 * extent there, from the target's source map. */
function clips(outDir, targets) {
  const out = new Map()
  for (const { target } of targets) {
    const map = readJson(join(outDir, `${target}-source-map.json`))
    for (const label of map?.labels || []) {
      if (Number.isSafeInteger(label.page) && Number.isFinite(label.yTop) && Number.isFinite(label.yBottom) && label.yBottom > label.yTop) {
        out.set(`${target}\u0000${label.label}`, { page: label.page, yTop: label.yTop, yBottom: label.yBottom })
      }
    }
  }
  return out
}

export async function writePaperLean({ name, srcDir, outDir, mainFiles, sourceRevision, readingInput, readAcceptedReadings, log = () => {} }) {
  const file = join(outDir, paperLeanFile(mainFiles[0]))
  const paths = companionPaths(srcDir)
  if (!paths.length || !readAcceptedReadings || !/^[a-f0-9]{40}$/.test(sourceRevision || '') || !/^[a-f0-9]{40}$/.test(readingInput || '')) {
    rmSync(file, { force: true })
    return null
  }
  const admitted = await readAcceptedReadings([...paths, ...paths.map(leanCheckRecordPath)])
  const companions = paths.filter(path => admitted.has(path)).map(path => ({ file: path, content: readFileSync(join(srcDir, path), 'utf8') }))
  const records = new Map(companions.map(c => c.file)
    .filter(path => admitted.has(leanCheckRecordPath(path)) && existsSync(join(srcDir, leanCheckRecordPath(path))))
    .map(path => [path, readFileSync(join(srcDir, leanCheckRecordPath(path)), 'utf8')]))
  const read = rel => {
    const full = join(srcDir, rel)
    return existsSync(full) ? readFileSync(full, 'utf8') : null
  }
  const targets = mainFiles.map((root, index) => {
    const target = basename(root, '.tex')
    return { target, root, read, body: index === 0, theoremMap: readJson(join(outDir, `${target}-theorem-map.json`)) || {} }
  })
  const { rows, reached } = paperLeanCorrespondence({ targets, companions, records })
  const where = clips(outDir, targets)
  for (const row of rows) if (!row.repeat) row.clip = where.get(row.key) || null
  const record = { project: name, revision: sourceRevision, input: readingInput, targets: targets.map(t => ({ target: t.target, root: t.root })), reached, rows }
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(record))
  renameSync(tmp, file)
  log(`Paper ⇄ Lean: ${reached} rows from the body results, ${rows.length - reached} not reached`)
  return record
}
