/**
 * Writing the per-agent interaction-mode file.
 *
 * The daemon owns this. The agent's own MCP server does not, because the MCP
 * server is a child of the process being gated and dies with the session: the
 * gated party must not own the gate state. Skip's lean, for the reason he gave
 * — "advantage of daemon is it's like, persistent" (chat#9234981).
 *
 * The server stays the authority: the UI sets the mode on the agents row, and
 * the daemon mirrors its own machine's agents into these files. This module is
 * the write half; the hook (bin/agent-mode-hook.mjs) is the read half and never
 * writes.
 *
 * Writes are atomic (temp file + rename) because the hook reads this file on
 * every tool call. A torn read would be a `malformed` fault, which denies — so
 * a non-atomic write would turn every mode change into a burst of refusals.
 */

import fs from 'fs'
import path from 'path'
import { DEFAULT_MINT_MODE, MODES, modeDir, modeFilePath, readMode } from '../shared/agent-mode.mjs'

/** Write one agent's mode file atomically. Returns the path written. */
export function writeModeFile({ id, mode, setBy, revision = null, env = process.env } = {}) {
  if (!MODES.includes(mode)) throw new Error(`refusing to write mode ${JSON.stringify(mode)}; expected one of ${MODES.join(', ')}`)
  const file = modeFilePath(id, env)
  if (!file) throw new Error(`refusing to write a mode file for unusable agent id ${JSON.stringify(String(id || ''))}`)
  fs.mkdirSync(modeDir(env), { recursive: true })
  const body = `${JSON.stringify({
    schema: 1,
    mode,
    setBy: setBy || 'daemon',
    at: new Date().toISOString(),
    ...(revision == null ? {} : { revision }),
  }, null, 2)}\n`
  // Same directory, so the rename is atomic on this filesystem.
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, body, { mode: 0o644 })
  fs.renameSync(tmp, file)
  return file
}

/**
 * At mint: make sure the agent has a mode before its first tool call.
 *
 * Default is `write`, which is Skip's decision and his reason — "i think rw on
 * mint bc otherwise like...incapacitated agents in a crisis" (chat#9234823).
 * An agent that comes up unable to act is the failure being avoided, so this
 * runs before launch rather than after registration.
 *
 * BOTH identities get a file when both are known. The local id is the one that
 * always exists at launch (see modeIdentityCandidates: FLEET_ID is conditional
 * in claude.mjs, FLEET_LOCAL_ID is not), and the fleet id is the one the UI
 * will later set a mode against. Writing only one of them leaves either the
 * freshly minted agent ungated-and-denied or the UI's change unreadable.
 *
 * An existing file is never overwritten: a wake or resume must not silently
 * promote an agent Skip had put in Talk back to Write.
 */
export function ensureModeAtMint({ localAgentId = null, fleetId = null, setBy = 'mint', env = process.env } = {}) {
  const ids = [fleetId, localAgentId].map(v => String(v || '').trim()).filter(Boolean)
  if (!ids.length) return { written: [], kept: [], skipped: 'no usable agent identity at mint' }
  // If ANY identity already carries a mode, that is this agent's mode; copy it
  // to the others rather than defaulting them, so the two names never disagree.
  let existing = null
  for (const id of ids) {
    const row = readMode(id, { env })
    if (!row.fault) { existing = row.mode; break }
  }
  const mode = existing || DEFAULT_MINT_MODE
  const written = []
  const kept = []
  for (const id of ids) {
    const row = readMode(id, { env })
    if (!row.fault) { kept.push(id); continue }
    try {
      writeModeFile({ id, mode, setBy: existing ? 'mint-sync' : setBy, env })
      written.push(id)
    } catch {
      // A mode file that cannot be written is a real problem, but it is the
      // HOOK's job to refuse on its absence — failing the launch here would
      // turn a disk problem into "no agents can be minted". The hook's message
      // names the path and the repair.
    }
  }
  return { written, kept, mode }
}

/**
 * Daemon ready (first connect and every reconnect, so this covers a restart):
 * make sure every agent this daemon believes is live has a mode file.
 *
 * This is the LOCAL half of a two-source design, declared rather than
 * substituted. The server is the authority and `rebuildModeFiles` below is the
 * half that applies it; this one exists because a daemon can come back before
 * any server-side mode has been set, and an agent whose file vanished would
 * then be denied every call until someone noticed. Idempotent: an existing mode
 * is kept, so this can never promote an agent out of Talk, and it never
 * overrides a server row — when a server mode arrives, rebuildModeFiles writes
 * over whatever this left.
 *
 * `liveAgents` is [{ fleetId, localAgentId, harness }]. Claude only: nothing
 * else installs the gate, and a mode file for an unenforced harness would show
 * a mode in the UI that nothing is enforcing.
 */
export function ensureModesForLiveAgents(liveAgents = [], { env = process.env } = {}) {
  const outcome = []
  for (const agent of liveAgents) {
    if (String(agent?.harness || 'claude').toLowerCase() !== 'claude') continue
    const localAgentId = agent?.localAgentId || null
    const fleetId = agent?.fleetId || null
    if (!localAgentId && !fleetId) continue
    try {
      const result = ensureModeAtMint({ localAgentId, fleetId, setBy: 'daemon-ready', env })
      outcome.push({ fleetId, localAgentId, ...result })
    } catch (e) {
      outcome.push({ fleetId, localAgentId, error: e.message })
    }
  }
  return outcome
}

/**
 * Daemon start: rebuild files from the server's rows, which are the authority.
 * `rows` is [{ fleetId, localAgentId, mode, revision }]. Returns a per-row
 * outcome so the caller can log what it actually did rather than claim a count.
 */
export function rebuildModeFiles(rows = [], { setBy = 'daemon-rebuild', env = process.env } = {}) {
  const outcome = []
  for (const row of rows) {
    const ids = [row?.fleetId, row?.localAgentId].map(v => String(v || '').trim()).filter(Boolean)
    if (!ids.length) { outcome.push({ row, ok: false, error: 'no usable identity' }); continue }
    const mode = MODES.includes(row?.mode) ? row.mode : DEFAULT_MINT_MODE
    for (const id of ids) {
      try {
        writeModeFile({ id, mode, setBy, revision: row?.revision ?? null, env })
        outcome.push({ id, mode, ok: true })
      } catch (e) {
        outcome.push({ id, mode, ok: false, error: e.message })
      }
    }
  }
  return outcome
}

/** Remove an agent's mode files. For a dead agent, so the directory does not grow forever. */
export function removeModeFiles({ localAgentId = null, fleetId = null, env = process.env } = {}) {
  const removed = []
  for (const id of [fleetId, localAgentId].map(v => String(v || '').trim()).filter(Boolean)) {
    const file = modeFilePath(id, env)
    if (!file) continue
    try {
      fs.rmSync(file)
      removed.push(file)
    } catch {
      // Already gone is the desired state.
    }
  }
  return removed
}

export { modeDir, modeFilePath }
export const MODE_DIR_FOR_TESTS = (env = process.env) => path.resolve(modeDir(env))
