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
import { createHash } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { discardMcpReady } from '../shared/mcp-ready.mjs'

export const CLAUDE_KICKOFF_TIMEOUT_MS = 60_000
export const KICKOFF_PENDING_DIR = path.join(os.tmpdir(), 'tlda-claude-kickoff-pending')

function pendingPath(dir, tmuxSocket, tmuxSession) {
  const key = createHash('sha256').update(`${tmuxSocket || ''}\0${tmuxSession}`).digest('hex').slice(0, 32)
  return path.join(dir, `${key}.json`)
}

export function readPendingKickoff({ dir = KICKOFF_PENDING_DIR, tmuxSocket = null, tmuxSession }) {
  try {
    const record = JSON.parse(fs.readFileSync(pendingPath(dir, tmuxSocket, tmuxSession), 'utf8'))
    return record?.tmuxSession === tmuxSession && (record.tmuxSocket || null) === (tmuxSocket || null) ? record : null
  } catch {
    return null
  }
}

function writePendingKickoff(dir, record) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(pendingPath(dir, record.tmuxSocket, record.tmuxSession), JSON.stringify(record))
}

function dropPendingKickoff(dir, tmuxSocket, tmuxSession) {
  fs.rmSync(pendingPath(dir, tmuxSocket, tmuxSession), { force: true })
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

/**
 * Type the kickoff once the MCP behind `mcpReadyFile` has listed its tools.
 * Returns `{ delivered: true }`, or `{ delivered: false, stage, reason,
 * pendingRecorded }` with a record left for the next wake of this runtime.
 */
export async function deliverClaudeKickoff({
  inject, paneAlive, tmuxSession, tmuxSocket = null, prompt, mcpReadyFile,
  pendingDir = KICKOFF_PENDING_DIR, timeoutMs = CLAUDE_KICKOFF_TIMEOUT_MS,
}) {
  const report = {}
  if (await inject(tmuxSession, prompt, { tmuxSocket, mcpReadyFile, report, timeoutMs })) {
    try { dropPendingKickoff(pendingDir, tmuxSocket, tmuxSession) } catch { /* the runtime check retires it */ }
    discardMcpReady(mcpReadyFile)
    return { delivered: true }
  }
  const stage = report.stage || null
  const reason = failureReason(stage, mcpReadyFile, timeoutMs)
  let pendingRecorded = false
  const pane = await paneAlive(tmuxSession, { tmuxSocket }).catch(() => null)
  if (pane?.alive && pane.pids?.length) {
    try {
      writePendingKickoff(pendingDir, { tmuxSocket, tmuxSession, panePids: pane.pids, mcpReadyFile, stage, failedAt: new Date().toISOString() })
      pendingRecorded = true
    } catch (error) {
      return { delivered: false, stage, reason: `${reason}; the retry record could not be written to ${pendingDir}: ${error.message}`, pendingRecorded }
    }
  }
  return { delivered: false, stage, reason, pendingRecorded }
}

/**
 * On a wake that found a live runtime: deliver a kickoff still owed to that
 * same runtime. Returns null when none is owed.
 */
export async function retryPendingClaudeKickoff({
  inject, paneAlive, tmuxSession, tmuxSocket = null, prompt,
  pendingDir = KICKOFF_PENDING_DIR, timeoutMs = CLAUDE_KICKOFF_TIMEOUT_MS,
}) {
  const record = readPendingKickoff({ dir: pendingDir, tmuxSocket, tmuxSession })
  if (!record) return null
  const pane = await paneAlive(tmuxSession, { tmuxSocket }).catch(() => null)
  if (!pane?.probed) return null
  if (!pane.alive || !samePids(pane.pids.map(Number), (record.panePids || []).map(Number))) {
    dropPendingKickoff(pendingDir, tmuxSocket, tmuxSession)
    return null
  }
  const result = await deliverClaudeKickoff({ inject, paneAlive, tmuxSession, tmuxSocket, prompt, mcpReadyFile: record.mcpReadyFile, pendingDir, timeoutMs })
  return { ...result, retried: true, owedSince: record.failedAt }
}
