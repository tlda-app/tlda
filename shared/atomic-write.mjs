// atomic-write.mjs — one durable atomic file write, shared.
//
// Moved verbatim from server/lib/source-room-daemon.mjs so the daemon's
// project sync reuses the same write: pending file, fsync, atomic rename,
// fsync the file and its directory. Both importers get byte-identical
// behavior from this one definition.
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

function syncFile(path) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export function atomicWrite(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  const pending = `${path}.pending-${process.pid}-${randomUUID()}`
  writeFileSync(pending, content)
  syncFile(pending)
  renameSync(pending, path)
  syncFile(path)
  syncFile(dirname(path))
}
