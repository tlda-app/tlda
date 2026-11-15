/**
 * Writing the per-agent course-lock files (shared/course-lock.mjs).
 *
 * The server decides which agents belong to the course; the daemon mirrors its
 * own machine's agents into these files, exactly as it mirrors interaction
 * modes (agent-mode-file.mjs). The hook reads them and never writes. Writes
 * are atomic because the hook reads on every tool call.
 */

import fs from 'node:fs'
import path from 'node:path'
import { courseLockDir, courseLockFilePath } from '../shared/course-lock.mjs'

/**
 * The daemon's mirror of the server's rows:
 * `{ courseProject, courseRoot, rows: [{ fleetId, localAgentId, course }] }`.
 *
 * Only course agents get a file. The hook refuses on a positive course record
 * alone (shared/course-lock.mjs), so any other agent needs none. A file is
 * written only when its content changes, and removed when its agent leaves the
 * course. Each course row is written under its fleet id and the `localAgentId`
 * the daemon resolved for it, because a freshly minted agent may carry only its
 * local id.
 *
 * The server syncs on every mint, login, binding and project change. Writing
 * every agent's file synchronously on each sync (7,822 files for 4,015 agents
 * on 2026-11-15) held the daemon's event loop for tens of seconds at a time,
 * which timed out identity lookups and attachment downloads and delayed its
 * own shutdown. All file work here is asynchronous.
 *
 * One mirror per daemon process. The first sync reads the directory once and
 * removes every file this sync does not want, which assumes one daemon per
 * home directory, as on every current machine.
 */
export function createCourseLockMirror({ env = process.env } = {}) {
  let current = null // file -> body this process knows is on disk
  let running = Promise.resolve()

  async function sync({ courseProject = null, courseRoot = null, rows = [] } = {}) {
    const dir = courseLockDir(env)
    const body = `${JSON.stringify({ schema: 1, course: true, courseProject, courseRoot }, null, 2)}\n`
    const wanted = new Map()
    const failed = []
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.course !== true || !row.fleetId) continue
      for (const id of new Set([row.fleetId, row.localAgentId].filter(Boolean))) {
        const file = courseLockFilePath(id, env)
        if (file) wanted.set(file, id)
        else failed.push({ id, error: `unusable agent id ${JSON.stringify(String(id))}` })
      }
    }
    await fs.promises.mkdir(dir, { recursive: true })
    if (current === null) {
      current = new Map()
      for (const name of await fs.promises.readdir(dir)) {
        if (name.endsWith('.json')) current.set(path.join(dir, name), null)
      }
    }
    let removed = 0
    for (const file of [...current.keys()]) {
      if (wanted.has(file)) continue
      try {
        await fs.promises.rm(file, { force: true })
        current.delete(file)
        removed++
      } catch (e) {
        failed.push({ id: path.basename(file), error: e.message })
      }
    }
    let written = 0
    for (const [file, id] of wanted) {
      if (current.get(file) === body) continue
      try {
        const tmp = `${file}.${process.pid}.tmp`
        await fs.promises.writeFile(tmp, body, { mode: 0o644 })
        await fs.promises.rename(tmp, file)
        current.set(file, body)
        written++
      } catch (e) {
        failed.push({ id, error: e.message })
      }
    }
    return { course: wanted.size, written, removed, failed }
  }

  return {
    // Syncs run one at a time, in arrival order: two overlapping syncs would
    // each act on a stale view of the directory.
    sync(update) {
      const next = running.then(() => sync(update))
      running = next.catch(() => {})
      return next
    },
  }
}

export function removeCourseLockFiles({ fleetId = null, localAgentId = null, env = process.env } = {}) {
  for (const id of [fleetId, localAgentId].filter(Boolean)) {
    const file = courseLockFilePath(id, env)
    if (file) fs.rmSync(file, { force: true })
  }
}
