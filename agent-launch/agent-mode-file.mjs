/**
 * Writing the per-agent interaction-mode file.
 *
 * The daemon owns this. The agent's own MCP server does not, because the MCP
 * server is a child of the process being gated and dies with the session: the
 * gated party must not own the gate state. The daemon is chosen because it is
 * persistent: it outlives any one agent session.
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
import os from 'os'
import path from 'path'
import { DEFAULT_MINT_MODE, MODES, isEnforcedHarness, modeDir, modeFilePath, readMode } from '../shared/agent-mode.mjs'
import { MintStore } from '../daemon/mint-store.mjs'
import { createLocalAgentLedger } from './local-agent-ledger.mjs'

function openDefaultLocalIdResolver(env = process.env) {
  const configDir = env.TLDA_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.config', 'tlda')
  const mintDb = path.join(configDir, 'daemon-mints.sqlite')
  let mintStore = null
  let ownedLedger = null
  try {
    if (fs.existsSync(mintDb)) mintStore = new MintStore(mintDb)
  } catch {
    mintStore = null
  }
  try {
    const ledgerDb = path.join(configDir, 'fleet-daemon.db')
    if (fs.existsSync(ledgerDb)) ownedLedger = createLocalAgentLedger(ledgerDb)
  } catch {
    ownedLedger = null
  }
  return {
    resolve(fleetId) {
      if (!fleetId) return null
      let fromMint = null
      try {
        fromMint = mintStore?.getByFleetId?.(fleetId)?.mintId || null
      } catch {
        fromMint = null
      }
      if (fromMint) return fromMint
      try {
        return ownedLedger?.get?.(fleetId)?.localAgentId || null
      } catch {
        return null
      }
    },
    close() {
      try { mintStore?.close?.() } catch { /* already closed */ }
      try { ownedLedger?.close?.() } catch { /* already closed */ }
    },
  }
}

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
 * Default is `write`. An agent that comes up unable to act is the failure this
 * avoids, which matters most in an emergency.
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
 * promote an agent out of Talk back into Write.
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
 * Change an agent's mode: writes EVERY identity file for it, in one step.
 *
 * This is the only way a mode should be changed. Writing one identity's file
 * and leaving the other is what produced the live promotion defect on
 * a fleet-id file saying `write` beside a local-id file saying
 * `talk`, after which the agent read a file it had been put out of reach of.
 * The reader now refuses to guess between two disagreeing files, so a partial
 * write here does not silently promote an agent; it stops it working and says
 * why. Either way the fix is to never write a partial set.
 *
 * Returns the files written, so a caller can report what it did rather than
 * assume. A failure to write any one of them leaves the agent in the
 * disagreeing state the reader refuses, which is loud by design.
 */
export function setModeForAgent({ fleetId = null, localAgentId = null, mode, setBy = 'mode-change', revision = null, env = process.env } = {}) {
  const ids = [fleetId, localAgentId].map(v => String(v || '').trim()).filter(Boolean)
  if (!ids.length) throw new Error('setModeForAgent requires a fleet id or a local agent id')
  const written = []
  const failed = []
  for (const id of ids) {
    try {
      written.push(writeModeFile({ id, mode, setBy, revision, env }))
    } catch (e) {
      failed.push({ id, error: e.message })
    }
  }
  return { mode, written, failed, partial: failed.length > 0 && written.length > 0 }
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
 * `liveAgents` is [{ fleetId, localAgentId, harness }]. Enforced harnesses only
 * (claude, codex, muse, agy): retired harnesses such as goose install no gate,
 * and a mode file for an unenforced harness would show a mode in the UI that
 * nothing is enforcing.
 *
 * BOTH identities must be supplied when both are known. Passing only the fleet
 * id is what caused the live promotion defect: ensureModeAtMint could not see
 * the local-id file, found no mode for the fleet id, and defaulted it to
 * `write` beside a local file that said `talk`. The daemon resolves the local
 * id from its own ledger before calling this. An agent whose local id cannot be
 * resolved is SKIPPED rather than given a fleet-only file, because a half-known
 * agent is exactly the case that produced two disagreeing files.
 */
export function ensureModesForLiveAgents(liveAgents = [], { env = process.env, requireBothIdentities = true, resolveLocalAgentId = null } = {}) {
  // The caller (the daemon) knows only fleet ids, from its permission-ledger
  // bindings. The local id lives in the daemon mint store or local agent ledger.
  // Opened once per call rather than held by this helper: this runs on connect
  // and reconnect, not in a loop.
  let ownedResolver = null
  let resolve = resolveLocalAgentId
  if (!resolve) {
    ownedResolver = openDefaultLocalIdResolver(env)
    resolve = (fleetId) => ownedResolver.resolve(fleetId)
  }
  const outcome = []
  try {
    for (const agent of liveAgents) {
      if (!isEnforcedHarness(agent?.harness || 'claude')) continue
      const fleetId = agent?.fleetId || null
      let localAgentId = agent?.localAgentId || null
      if (!localAgentId && fleetId) {
        try { localAgentId = resolve(fleetId) } catch { localAgentId = null }
      }
      if (!localAgentId && !fleetId) continue
      // A fleet id with no resolvable local id is skipped. Writing a fleet-only
      // file for an agent that may already have a local-id file is the defect.
      if (requireBothIdentities && fleetId && !localAgentId) {
        outcome.push({ fleetId, localAgentId: null, skipped: 'local agent id unresolved; refusing to write a fleet-only mode file' })
        continue
      }
      try {
        const result = ensureModeAtMint({ localAgentId, fleetId, setBy: 'daemon-ready', env })
        outcome.push({ fleetId, localAgentId, ...result })
      } catch (e) {
        outcome.push({ fleetId, localAgentId, error: e.message })
      }
    }
  } finally {
    ownedResolver?.close?.()
  }
  return outcome
}

/**
 * Daemon start: rebuild files from the server's rows, which are the authority.
 * `rows` is [{ fleetId, localAgentId, mode, revision }]. When the server row
 * carries only `fleetId`, resolve `localAgentId` locally so both identity files
 * stay equal rather than tripping `identities-disagree`. Returns a per-row
 * outcome so the caller can log what it actually did rather than claim a count.
 */
export function rebuildModeFiles(rows = [], { setBy = 'daemon-rebuild', env = process.env, resolveLocalAgentId = null } = {}) {
  let ownedResolver = null
  let resolve = resolveLocalAgentId
  if (!resolve) {
    ownedResolver = openDefaultLocalIdResolver(env)
    resolve = (fleetId) => ownedResolver.resolve(fleetId)
  }
  const outcome = []
  try {
    for (const row of rows) {
      const fleetId = row?.fleetId || null
      let localAgentId = row?.localAgentId || null
      if (!localAgentId && fleetId) {
        try { localAgentId = resolve(fleetId) } catch { localAgentId = null }
      }
      const ids = [...new Set([fleetId, localAgentId].map(v => String(v || '').trim()).filter(Boolean))]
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
  } finally {
    ownedResolver?.close?.()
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
