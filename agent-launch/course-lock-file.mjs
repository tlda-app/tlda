/**
 * Writing the per-agent course-lock files (shared/course-lock.mjs).
 *
 * The server decides which agents belong to the course; the daemon mirrors its
 * own machine's agents into these files, exactly as it mirrors interaction
 * modes (agent-mode-file.mjs). The hook reads them and never writes. Writes
 * are atomic because the hook reads on every tool call.
 */

import fs from 'node:fs'
import { courseLockDir, courseLockFilePath } from '../shared/course-lock.mjs'

export function writeCourseLockFile({ id, course, courseProject = null, courseRoot = null, env = process.env }) {
  const file = courseLockFilePath(id, env)
  if (!file) throw new Error(`refusing to write a course-lock file for unusable agent id ${JSON.stringify(String(id || ''))}`)
  fs.mkdirSync(courseLockDir(env), { recursive: true })
  const body = `${JSON.stringify({ schema: 1, course: !!course, courseProject, courseRoot, at: new Date().toISOString() }, null, 2)}\n`
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, body, { mode: 0o644 })
  fs.renameSync(tmp, file)
  return file
}

/**
 * Mirror the server's rows: `{ courseProject, courseRoot, rows: [{ fleetId, course }] }`.
 * Each row is written under the fleet id and the local id the daemon resolves
 * for it, because a freshly minted agent may carry only its local id.
 */
export function mirrorCourseLock({ courseProject = null, courseRoot = null, rows = [] } = {}, { resolveLocalAgentId = () => null, env = process.env } = {}) {
  const outcome = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const fleetId = row?.fleetId || null
    let localAgentId = null
    try { localAgentId = fleetId ? resolveLocalAgentId(fleetId) : null } catch { localAgentId = null }
    for (const id of [...new Set([fleetId, localAgentId].filter(Boolean))]) {
      try {
        outcome.push({ id, ok: true, file: writeCourseLockFile({ id, course: row.course === true, courseProject, courseRoot, env }) })
      } catch (e) {
        outcome.push({ id, ok: false, error: e.message })
      }
    }
  }
  return outcome
}

export function removeCourseLockFiles({ fleetId = null, localAgentId = null, env = process.env } = {}) {
  for (const id of [fleetId, localAgentId].filter(Boolean)) {
    const file = courseLockFilePath(id, env)
    if (file) fs.rmSync(file, { force: true })
  }
}
