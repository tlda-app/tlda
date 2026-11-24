import { createHash } from 'node:crypto'
const sha = value => createHash('sha256').update(String(value ?? '')).digest('hex')
const lines = value => String(value ?? '').split('\n').filter(line => line.trim()).slice(0,512).map(sha)
export function textChange(path, before, after) {
  return { path, removed_line_sha256: lines(before), added_line_sha256: lines(after), before_sha256: sha(before), after_sha256: sha(after) }
}
// An Edit replaces a snippet, not whole lines: the first and last segments of
// `after` may be fragments of a longer line, so their hashes match no line of
// the committed file and the record would credit nobody. Only the segments
// between them are known to be whole lines. With none, the change carries no
// added hashes and matches by file.
export function snippetChange(path, before, after) {
  const interior = String(after ?? '').split('\n').slice(1, -1).join('\n')
  return { ...textChange(path, before, after), added_line_sha256: lines(interior) }
}
export function editOperation(kind, operationId, paths, changes = []) {
  const files = [...new Set(paths.filter(Boolean))].map(path => ({ path }))
  return operationId && files.length ? { operation_id: operationId, kind: String(kind).toLowerCase(), files, ...(changes.length ? { changes } : {}) } : null
}
