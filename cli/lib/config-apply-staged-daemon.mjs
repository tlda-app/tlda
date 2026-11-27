// Off-host planning for a single already-installed daemon. This module has no
// file or service mutation path, and a staged declaration never selects authority.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'
import { validateDaemonConfig } from '../../agent-launch/permission-ledger.mjs'
import { resolveStrictEnvironmentAuthority } from '../../shared/daemon-config-schema.mjs'
import { plistValue } from './config-apply-verification.mjs'

export function readStagedDaemonFile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('Expected a regular file: ' + file)
    return { bytes: readFileSync(fd), mode: stat.mode & 0o7777 }
  } finally {
    closeSync(fd)
  }
}

function declaration(bytes) {
  let text, doc, config
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    doc = parseDocument(text, { prettyErrors: false })
    if (doc.errors.length) throw doc.errors[0]
    config = doc.toJS()
  } catch {
    throw new Error('Expected valid UTF-8 daemon YAML')
  }
  return { text, doc, config: validateDaemonConfig(config) }
}

// Match a single scalar replacement or a single insertion, including the
// inserted field's whitespace / flow-map comma. Preserve every unrelated byte
// (owner comments, anchors, ordering, BOM and line endings included).
function onlyRuntimeRootEdited(before, after, envName) {
  const path = ['environments', 'values', envName]
  const entry = after.doc.getIn(path, true)
  const pair = entry?.items?.find(item => item.key?.value === 'runtimeRoot')
  if (!pair?.key.range || !pair.value?.range) return false
  const [start, end] = pair.value.range
  const old = before.doc.getIn([...path, 'runtimeRoot'], true)
  if (old?.range) {
    return after.text === before.text.slice(0, old.range[0]) + after.text.slice(start, end) + before.text.slice(old.range[1])
  }
  // The common prefix may end inside the new field's indentation.
  const keyStart = pair.key.range[0]
  let left = 0
  while (left < keyStart && before.text[left] === after.text[left]) left++
  const right = left + after.text.length - before.text.length
  return right >= end && /^[ \t\r\n,]*$/.test(after.text.slice(left, keyStart) + after.text.slice(end, right))
    && before.text === after.text.slice(0, left) + after.text.slice(right)
}

export function planStagedDaemon({ daemonFile, plistFile, current, installed, staged, envName, label, renderPlist }) {
  const before = declaration(current.bytes)
  const after = declaration(staged.bytes)
  const config = before.config, candidate = after.config
  const active = resolveStrictEnvironmentAuthority(config, envName).raw
  const next = resolveStrictEnvironmentAuthority(candidate, envName).raw
  if (active.fleetDaemon === false) throw new Error('Selected environment has no daemon job')
  if (!next.runtimeRoot) throw new Error('The staged environment must declare an absolute runtimeRoot')
  // Replacing the entry rather than mutating it also keeps sibling YAML aliases
  // from silently acquiring the selected environment's proposed runtime.
  const expected = structuredClone(config)
  expected.environments.values[envName] = { ...expected.environments.values[envName], runtimeRoot: next.runtimeRoot }
  if (!isDeepStrictEqual(expected, candidate) || !onlyRuntimeRootEdited(before, after, envName)) {
    throw new Error('The staged config may change only runtimeRoot for ' + envName)
  }

  const previousPlist = installed.bytes.toString('utf8')
  const installedRoot = plistValue(previousPlist, 'WorkingDirectory')
  if (plistValue(previousPlist, 'Label') !== label || !installedRoot) {
    throw new Error('Expected an installed XML daemon plist with matching Label and WorkingDirectory: ' + plistFile)
  }
  const planned = renderPlist(candidate, next.runtimeRoot.trim())
  return {
    currentRoot: active.runtimeRoot,
    installedRoot,
    plannedRoot: plistValue(planned, 'WorkingDirectory'),
    files: [
      { path: daemonFile, before: current, after: { mode: current.mode, bytes: staged.bytes } },
      { path: plistFile, before: installed, after: { mode: installed.mode, bytes: Buffer.from(planned) } },
    ],
  }
}

function sameFile(a, b) {
  return a.mode === b.mode && a.bytes.equals(b.bytes)
}

// Check the entire pair before returning any replacements, including files
// that did not need a write. Recover only steps completed by this operation.
export function stagedDaemonFileSteps(files, observed, { rollbackAfter } = {}) {
  const changed = files.filter(row => !sameFile(row.before, row.after))
  const written = rollbackAfter === undefined ? 0 : rollbackAfter
  if (!Number.isInteger(written) || written < 0 || written > changed.length || observed.length !== files.length) {
    throw new Error('Invalid staged daemon transition position')
  }
  const completed = changed.slice(0, written)
  for (const [i, row] of files.entries()) {
    const expected = completed.includes(row) ? row.after : row.before
    if (!sameFile(expected, observed[i])) throw new Error('Daemon configuration or plist changed concurrently: ' + row.path)
  }
  if (rollbackAfter === undefined) return changed.map(row => ({ path: row.path, ...row.after }))
  return completed.reverse().map(row => ({ path: row.path, ...row.before }))
}
