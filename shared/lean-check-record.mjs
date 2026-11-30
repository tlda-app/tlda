// A Lean check record is evidence, never authority: what one real Lean run
// reported about the endpoints of a companion file's reading blocks. It is
// written beside the companion as `<companion>.lean-check.json` by the
// `scripts/lean-check.mjs` producer, and read by the paper's Lean reading
// metadata to show each attached claim's status.
//
// {
//   "version": 1, "toolchain": "leanprover/lean4:v4.x.y", "file": "<companion path>",
//   "sha256": "<sha256 of the companion bytes checked>", "revision": "<source revision, if known>",
//   "checkedAt": "<ISO time>", "ok": true, "error": "<first Lean error, with position>"?,
//   "endpoints": [ { "label": "<tex label>", "name": "<fully qualified decl>",
//     "statement": "<Lean's pretty-printed type>", "axioms": ["..."], "sorry": false,
//     "error": "<first Lean error in this endpoint, with position>"?,
//     "mappings": [ { "project": "<project>", "label": "<its tex label>", "declaration": "<Lean name>"? } ]? } ]
// }
//
// `mappings` are the author's `-- uses:` lines in the block, copied as
// written. They say which claim of another project the author maps this
// claim onto; they are not evidence, carry no revision, and never change
// the endpoint's status.

// The axioms every classical Lean proof may use. Anything else an endpoint
// depends on is a named external input, shown as assumed.
export const STANDARD_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound'])
const SORRY = 'sorryAx'

import { maskLeanNonCode } from './symbolic-reading.mjs'

const isString = value => typeof value === 'string'

/** The record, or `{ error }` naming what is wrong with it. */
export function parseLeanCheckRecord(text) {
  let record
  try { record = JSON.parse(text) } catch (error) { return { error: `not JSON: ${error.message}` } }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { error: 'not an object' }
  if (record.version !== 1) return { error: `unsupported version ${JSON.stringify(record.version)}` }
  if (!isString(record.toolchain) || !record.toolchain) return { error: 'missing toolchain' }
  if (!isString(record.file) || !record.file) return { error: 'missing file' }
  if (!isString(record.sha256) || !/^[a-f0-9]{64}$/.test(record.sha256)) return { error: 'missing or malformed sha256' }
  if (typeof record.ok !== 'boolean') return { error: 'missing ok' }
  if (!Array.isArray(record.endpoints)) return { error: 'missing endpoints' }
  for (const [index, endpoint] of record.endpoints.entries()) {
    if (!endpoint || typeof endpoint !== 'object') return { error: `endpoint ${index} is not an object` }
    if (!isString(endpoint.label) || !endpoint.label) return { error: `endpoint ${index} has no label` }
    if (!isString(endpoint.name) || !endpoint.name) return { error: `endpoint ${index} has no name` }
    if (endpoint.axioms !== undefined && !(Array.isArray(endpoint.axioms) && endpoint.axioms.every(isString))) {
      return { error: `endpoint ${index} has malformed axioms` }
    }
    if (endpoint.mappings !== undefined && !(Array.isArray(endpoint.mappings) && endpoint.mappings.every(mapping =>
      mapping && typeof mapping === 'object' && isString(mapping.project) && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(mapping.project)
      && isString(mapping.label) && mapping.label && (mapping.declaration === undefined || isString(mapping.declaration))))) {
      return { error: `endpoint ${index} has malformed mappings` }
    }
  }
  return { record }
}

/**
 * The status of one reading block's endpoint.
 *
 * - not-checked: no record, or no endpoint for the label.
 * - stale: the record checked other bytes than the companion holds now.
 * - check-failed: the run failed for this endpoint (it did not elaborate, or
 *   the run as a whole failed); never shown as partial.
 * - partial: it elaborated with an admitted gap (`sorryAx`), or the block
 *   covers only a named part of the claim (its header's `part` text).
 * - checked: otherwise; nonstandard axioms are listed in `assumes`.
 *
 * Every status carries the declaration name where one exists, and the checked
 * revision and toolchain where a record exists.
 */
export function leanCheckStatus({ record = null, label, part = '', currentSha256, currentRevision = null, declaration = null, uses = [] }) {
  const endpoint = record?.endpoints.find(item => item.label === label) || null
  const base = {
    label,
    name: endpoint?.name || declaration || null,
    toolchain: record?.toolchain || null,
    checkedRevision: record?.revision || null,
    checkedSha256: record?.sha256 || null,
    checkedAt: record?.checkedAt || null,
    currentSha256,
    currentRevision,
    statement: endpoint?.statement || null,
    assumes: [],
    error: null,
    part: null,
    admitted: false,
    // The author's `-- uses:` mappings as the companion states them now,
    // whatever the status and with or without a record: statements, shown
    // with no checked revision, beside the evidence and apart from it.
    mappings: uses.map(({ project, label, declaration }) => ({ project, label, declaration: declaration || null })),
  }
  if (!endpoint) return { ...base, status: 'not-checked' }
  if (record.sha256 !== currentSha256) return { ...base, status: 'stale' }
  const error = endpoint.error || (record.ok ? null : record.error || 'the Lean run failed')
  if (error || !endpoint.statement) return { ...base, status: 'check-failed', error: error || `${endpoint.name} did not elaborate` }
  const axioms = endpoint.axioms || []
  const assumes = axioms.filter(name => name !== SORRY && !STANDARD_AXIOMS.has(name))
  const admitted = endpoint.sorry === true || axioms.includes(SORRY)
  if (admitted || part) {
    return { ...base, status: 'partial', assumes, part: part || null, admitted }
  }
  return { ...base, status: 'checked', assumes }
}

/** The record's sibling path for a companion file. */
export function leanCheckRecordPath(companionPath) {
  return `${companionPath}.lean-check.json`
}

// A declaration a check can record: a theorem or lemma, as scripts/lean-check.mjs
// records them. A definition, structure or instance is not a claim, so a block
// of them has no endpoint and is read as source, never as a pending check;
// `example` names nothing.
const NAMED = /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|unsafe|partial|nonrec)\s+)*(?:theorem|lemma)\s+([^\s:({\[]+)/u

/**
 * The one named declaration a reading block makes, with the namespaces open
 * where it stands; null when the block declares none or several. Read from
 * the companion's text, so a claim nobody has checked still names its endpoint.
 */
export function leanBlockDeclaration(content, { startLine, endLine }) {
  const lines = maskLeanNonCode(content).split('\n')
  const open = []
  for (const line of lines.slice(0, startLine - 1)) {
    const opened = /^\s*namespace\s+(\S+)/.exec(line)
    if (opened) { open.push(opened[1]); continue }
    const ended = /^\s*end\s+(\S+)/.exec(line)
    if (ended && open.at(-1) === ended[1]) open.pop()
  }
  const names = lines.slice(startLine - 1, endLine).filter(line => !/^\s/.test(line)).map(line => NAMED.exec(line)?.[1]).filter(Boolean)
  if (names.length !== 1) return null
  return names[0].startsWith('_root_.') ? names[0].slice('_root_.'.length) : [...open, names[0]].join('.')
}
