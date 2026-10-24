// The typed kickoff of a resumed Claude session, and what is owed when it
// could not be typed.
//
// A kickoff is typed once the session's tlda MCP has had its tools listed
// (shared/mcp-ready.mjs). When that does not happen within the wait, the launch
// fails but Claude keeps running, and the tools may still arrive. The next wake
// finds that runtime alive; without a record it would report the agent awake
// although it was never told to log in. So a failed kickoff leaves a record
// tied to that runtime (its tmux socket, session and pane pids), and a wake
// that finds the same runtime types the kickoff then. A different runtime in
// the seat drops the record: the kickoff it owed went with the old process.
import { createHash, randomUUID } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { discardMcpReady } from '../shared/mcp-ready.mjs'
import { kickoffMarker } from '../agent-runtime/status-classifier.mjs'

export const CLAUDE_KICKOFF_TIMEOUT_MS = 60_000
export const KICKOFF_PENDING_DIR = path.join(os.tmpdir(), 'tlda-claude-kickoff-pending')

function pendingKey(tmuxSocket, tmuxSession) {
  return createHash('sha256').update(`${tmuxSocket || ''}\0${tmuxSession}`).digest('hex').slice(0, 32)
}

const pendingPath = (dir, tmuxSocket, tmuxSession) => path.join(dir, `${pendingKey(tmuxSocket, tmuxSession)}.json`)

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function readRecord(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error(`the owed-kickoff record ${file} could not be read: ${error.message}`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`the owed-kickoff record ${file} is not JSON (${error.message}): ${JSON.stringify(text.slice(0, 200))}`)
  }
}

function writePendingKickoff(dir, record) {
  fs.mkdirSync(dir, { recursive: true })
  const file = pendingPath(dir, record.tmuxSocket, record.tmuxSession)
  const staging = `${file}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(staging, JSON.stringify(record))
  fs.renameSync(staging, file)
}

// Taking an owed kickoff is a rename of its record to a name carrying the
// taker's pid: exactly one wake's rename succeeds. A claim whose process is
// gone is taken over the same way. Returns null when nothing is owed,
// { heldBy } when a live process holds it, or the claimed record.
function claimPendingKickoff(dir, tmuxSocket, tmuxSession) {
  const key = pendingKey(tmuxSocket, tmuxSession)
  const claimedFile = path.join(dir, `${key}.claimed.${process.pid}.${randomUUID()}.json`)
  const candidates = [pendingPath(dir, tmuxSocket, tmuxSession)]
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`the owed-kickoff directory ${dir} could not be listed: ${error.message}`)
  }
  let heldBy = null
  for (const name of names) {
    const claimant = new RegExp(`^${key}\\.claimed\\.(\\d+)\\.`).exec(name)
    if (!claimant) continue
    if (pidAlive(Number(claimant[1]))) heldBy = Number(claimant[1])
    else candidates.push(path.join(dir, name))
  }
  for (const file of candidates) {
    try {
      fs.renameSync(file, claimedFile)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw new Error(`the owed-kickoff record ${file} could not be claimed: ${error.message}`)
    }
    const record = readRecord(claimedFile)
    if (!record) throw new Error(`the owed-kickoff record claimed as ${claimedFile} vanished`)
    return { record, claimedFile, takenFrom: file }
  }
  return heldBy ? { heldBy } : null
}

function samePids(a = [], b = []) {
  const left = [...a].sort()
  const right = [...b].sort()
  return left.length === right.length && left.every((pid, i) => pid === right[i])
}

function failureReason(stage, mcpReadyFile, timeoutMs) {
  const seconds = timeoutMs / 1000
  if (stage === 'mcp-tools-not-listed') return `Claude's prompt was up but its tlda MCP had not been asked for its tools (${mcpReadyFile} absent) after ${seconds}s`
  if (stage === 'submit-unconfirmed') return `the kickoff was typed but did not leave the composer within ${seconds}s`
  return `no idle Claude prompt appeared within ${seconds}s`
}

// A submission the injector could not confirm may still have gone through:
// the capture can fail after Enter took. Claude writes a submitted prompt to
// the session transcript, so that decides. true: submitted; false: not in the
// transcript; throws when the transcript cannot be read.
export function kickoffInTranscript(transcriptPath, prompt, sinceIso) {
  if (!transcriptPath) throw new Error('no transcript is known for this session')
  let text
  try {
    text = fs.readFileSync(transcriptPath, 'utf8')
  } catch (error) {
    throw new Error(`the transcript ${transcriptPath} could not be read: ${error.message}`)
  }
  const marker = kickoffMarker(prompt)
  const since = Date.parse(sinceIso)
  for (const line of text.split('\n')) {
    if (!line.includes(JSON.stringify(marker).slice(1, -1))) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (entry?.type !== 'user') continue
    const at = Date.parse(entry.timestamp || '')
    if (Number.isFinite(since) && Number.isFinite(at) && at < since) continue
    const content = entry.message?.content
    const said = typeof content === 'string' ? content : (Array.isArray(content) ? content.map((part) => part?.text || '').join('') : '')
    if (said.includes(marker)) return true
  }
  return false
}

/**
 * Type the kickoff once the MCP behind `mcpReadyFile` has listed its tools.
 * Returns `{ delivered: true }`, or `{ delivered: false, stage, reason,
 * pendingRecorded }` with a record left for the next wake of this runtime.
 */
export async function deliverClaudeKickoff({
  inject, paneAlive, tmuxSession, tmuxSocket = null, prompt, mcpReadyFile, transcriptPath = null,
  pendingDir = KICKOFF_PENDING_DIR, timeoutMs = CLAUDE_KICKOFF_TIMEOUT_MS,
}) {
  const report = {}
  const typedAfter = new Date().toISOString()
  if (await inject(tmuxSession, prompt, { tmuxSocket, mcpReadyFile, report, timeoutMs })) {
    discardMcpReady(mcpReadyFile)
    return { delivered: true }
  }
  let stage = report.stage || null
  let reason = failureReason(stage, mcpReadyFile, timeoutMs)
  if (stage === 'submit-unconfirmed') {
    let submitted
    try {
      submitted = kickoffInTranscript(transcriptPath, prompt, typedAfter)
    } catch (error) {
      reason = `${reason}, and whether it was submitted is unknown: ${error.message}`
    }
    if (submitted === true) {
      discardMcpReady(mcpReadyFile)
      return { delivered: true, reconciled: 'transcript' }
    }
    if (submitted === false) {
      // Not in the transcript, and the injector cleared the composer: untyped.
      stage = 'submit-not-found'
      reason = `${reason}; ${transcriptPath} has no such prompt, so it was not submitted`
    }
  }
  let pendingRecorded = false
  let pane
  try {
    pane = await paneAlive(tmuxSession, { tmuxSocket })
  } catch (error) {
    pane = { probed: false, error: error.message }
  }
  if (pane?.alive && pane.pids?.length) {
    try {
      writePendingKickoff(pendingDir, { tmuxSocket, tmuxSession, panePids: pane.pids, mcpReadyFile, transcriptPath, typedAfter, stage, failedAt: new Date().toISOString() })
      pendingRecorded = true
    } catch (error) {
      reason = `${reason}; the record owing it to this runtime could not be written to ${pendingDir}: ${error.message}`
    }
  } else if (!pane?.probed) {
    reason = `${reason}; whether Claude is still running is unknown${pane?.error ? ` (${pane.error})` : ''}, so nothing records the kickoff as owed`
  }
  return { delivered: false, stage, reason, pendingRecorded }
}

/**
 * On a wake that found a live runtime: deliver a kickoff still owed to that
 * same runtime. Returns null only when none is owed; anything this cannot
 * establish (an unreadable record, a pane it could not probe, a claim another
 * wake holds) comes back as not delivered, for the caller to refuse.
 */
export async function retryPendingClaudeKickoff({
  inject, paneAlive, tmuxSession, tmuxSocket = null, prompt,
  pendingDir = KICKOFF_PENDING_DIR, timeoutMs = CLAUDE_KICKOFF_TIMEOUT_MS,
}) {
  const unknown = (reason, extra = {}) => ({ delivered: false, retried: true, stage: 'kickoff-owed-unknown', reason, pendingRecorded: true, ...extra })
  let claim
  try {
    claim = claimPendingKickoff(pendingDir, tmuxSocket, tmuxSession)
  } catch (error) {
    return unknown(error.message)
  }
  if (!claim) return null
  if (claim.heldBy) {
    return { delivered: false, retried: true, stage: 'kickoff-claimed', reason: `another wake (pid ${claim.heldBy}) is delivering the kickoff owed to this runtime`, pendingRecorded: true }
  }
  const { record, claimedFile } = claim
  const release = () => fs.renameSync(claimedFile, pendingPath(pendingDir, tmuxSocket, tmuxSession))
  // The claim is retired whatever the outcome: a failure has written its own
  // record. A claim that cannot be removed is reported, not swallowed: its
  // live pid would hold every later wake of this seat.
  const settle = (result) => {
    try {
      fs.rmSync(claimedFile, { force: true })
      return result
    } catch (error) {
      return { ...result, recordError: `the claimed record ${claimedFile} could not be removed: ${error.message}` }
    }
  }
  let pane
  try {
    pane = await paneAlive(tmuxSession, { tmuxSocket })
  } catch (error) {
    pane = { probed: false, error: error.message }
  }
  if (!pane?.probed) {
    release()
    return unknown(`a kickoff is owed since ${record.failedAt} to the runtime with pane pids ${JSON.stringify(record.panePids)}, and the pane probe could not say whether that runtime is still there${pane?.error ? ` (${pane.error})` : ''}`, { owedSince: record.failedAt })
  }
  if (!pane.alive || !samePids(pane.pids.map(Number), (record.panePids || []).map(Number))) {
    const settled = settle(null)
    if (settled?.recordError) return unknown(settled.recordError)
    return null
  }
  // Only a kickoff known not to have been submitted is typed again.
  if (record.stage === 'submit-unconfirmed') {
    let submitted
    try {
      submitted = kickoffInTranscript(record.transcriptPath, prompt, record.typedAfter)
    } catch (error) {
      release()
      return unknown(`the kickoff owed since ${record.failedAt} was typed but its submission was never confirmed, and it cannot be checked now: ${error.message}`, { owedSince: record.failedAt })
    }
    if (submitted) return settle({ delivered: true, reconciled: 'transcript', retried: true, owedSince: record.failedAt })
  }
  const result = await deliverClaudeKickoff({ inject, paneAlive, tmuxSession, tmuxSocket, prompt, mcpReadyFile: record.mcpReadyFile, transcriptPath: record.transcriptPath, pendingDir, timeoutMs })
  return settle({ ...result, retried: true, owedSince: record.failedAt })
}
