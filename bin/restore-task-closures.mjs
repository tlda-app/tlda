#!/usr/bin/env node
// Operator inverse of a captured mistaken closure. Defaults to no writes.
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { getFleetServerUrl, getRwToken } from '../shared/config.mjs'
import { taskStateDigest } from '../shared/task-state-digest.mjs'

export function snapshotTask(row) {
  return {
    ...row,
    blockedBy: row.blocked_by ? JSON.parse(row.blocked_by) : undefined,
    success_criteria: typeof row.success_criteria === 'string' ? JSON.parse(row.success_criteria) : row.success_criteria || undefined,
    acknowledged: !!row.acknowledged, reported: !!row.reported, synthetic: !!row.synthetic,
    metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || null,
  }
}

export function restorationEntries(closedRows, beforePages, closedBy, closeReason) {
  if (!Array.isArray(closedRows) || !closedRows.length) throw Error('closed snapshot must be a nonempty task array')
  const before = new Map(beforePages.flatMap(page => page.tasks).map(row => [row.id, snapshotTask(row)]))
  if (new Set(closedRows.map(row => row.id)).size !== closedRows.length) throw Error('duplicate target IDs')
  return closedRows.map(row => {
    const current = snapshotTask(row)
    const original = before.get(current.id)
    if (!original || !['pending', 'blocked', 'working', 'idle', 'rejected'].includes(original.status) || original.completed_at != null) throw Error(`missing original open record: ${current.id}`)
    if (current.status !== 'done' || current.metadata?.closed_by !== closedBy || current.metadata?.close_reason !== closeReason) throw Error(`closure identity mismatch: ${current.id}`)
    const closedMetadata = { ...(original.metadata || {}), closed_by: closedBy, close_reason: closeReason }
    if (taskStateDigest(current.metadata) !== taskStateDigest(closedMetadata)) throw Error(`non-closure metadata changed: ${current.id}`)
    const unchanged = task => Object.fromEntries(Object.entries(task).filter(([key]) => !['status', 'completed_at', 'metadata', 'updated_at'].includes(key)))
    if (taskStateDigest(unchanged(current)) !== taskStateDigest(unchanged(original))) throw Error(`non-closure fields changed: ${current.id}`)
    return { id: current.id, owner: current.agent, expectedDigest: taskStateDigest(current), previous: { status: original.status, completed_at: original.completed_at, metadata: original.metadata } }
  })
}

async function main() {
  const { values } = parseArgs({ options: {
    before: { type: 'string' }, closed: { type: 'string' }, 'closed-by': { type: 'string' }, 'close-reason': { type: 'string' },
    by: { type: 'string' }, reason: { type: 'string' }, env: { type: 'string', default: 'testing' }, apply: { type: 'boolean', default: false },
  } })
  for (const name of ['before', 'closed', 'closed-by', 'close-reason', 'by', 'reason']) if (!values[name]) throw Error(`missing --${name}`)
  const entries = restorationEntries(JSON.parse(readFileSync(values.closed, 'utf8')), JSON.parse(readFileSync(values.before, 'utf8')), values['closed-by'], values['close-reason'])
  const token = process.env.TLDA_TOKEN_AGENT || process.env.TLDA_TOKEN_RW || getRwToken()
  const endpoint = new URL('/api/tasks/restore-closures', getFleetServerUrl(values.env))
  const request = async (batch, dryRun) => {
    const response = await fetch(endpoint, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ entries: batch, closed_by: values['closed-by'], close_reason: values['close-reason'], by: values.by, reason: values.reason, dry_run: dryRun }) })
    const result = await response.json()
    if (!response.ok || !result.ok) throw Error(`restoration HTTP ${response.status}: ${result.error || 'refused'}`)
    console.log(JSON.stringify({ phase: dryRun ? 'dry-run' : 'apply', ...result }))
    if (result.skipped_count || result.restored_count !== batch.length) throw Error('captured state no longer matches; inspect excluded tasks before continuing')
  }
  const batches = []
  for (let offset = 0; offset < entries.length; offset += 100) batches.push(entries.slice(offset, offset + 100))
  for (const batch of batches) await request(batch, true)
  if (values.apply) for (const batch of batches) await request(batch, false)
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
