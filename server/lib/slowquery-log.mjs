// The slow-query log, `~/.config/tlda/slowquery.log`: one JSON line per slow
// statement, search request, search leg or document search. Every process
// that records one writes through here.
//
// Bounded. Nothing ever removed a line, and on testing the file reached 743 MB
// on a disk at about 90% (2026-11-30). When the file passes the cap it is
// renamed to `slowquery.log.1`, replacing the previous one, and a new file
// starts. So at most twice the cap is kept, and the newest lines are always in
// `slowquery.log`.
//
// Several processes append to the one file (the server, the store worker, the
// search children, the project-files worker). Each checks the size itself,
// every CHECK_EVERY lines it writes, so a check costs one stat per that many
// lines. Two processes can both rotate in the same moment, which loses at most
// the older generation of a diagnostic log.
import { appendFile, rename, stat } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_SLOWQUERY_LOG_MAX_BYTES = 64 * 1024 * 1024
const CHECK_EVERY = 100

const maxBytes = () => Number(process.env.TLDA_SLOWQUERY_LOG_MAX_BYTES) > 0
  ? Number(process.env.TLDA_SLOWQUERY_LOG_MAX_BYTES)
  : DEFAULT_SLOWQUERY_LOG_MAX_BYTES

export function slowQueryLogPath() {
  return join(homedir(), '.config', 'tlda', 'slowquery.log')
}

let written = 0
let rotating = false

export function appendSlowQueryLine(entry, label = 'slowquery') {
  let line
  try {
    line = JSON.stringify(entry) + '\n'
  } catch {
    return
  }
  const file = slowQueryLogPath()
  appendFile(file, line, err => {
    if (err) {
      console.warn(`[${label}] append to ${file} failed: ${err.message}`)
      return
    }
    if (++written % CHECK_EVERY !== 1 || rotating) return
    rotating = true
    stat(file, (statError, info) => {
      if (statError || info.size <= maxBytes()) {
        rotating = false
        return
      }
      rename(file, `${file}.1`, renameError => {
        rotating = false
        if (renameError && renameError.code !== 'ENOENT') {
          console.warn(`[${label}] could not rotate ${file} at ${info.size} bytes: ${renameError.message}`)
        }
      })
    })
  })
}
