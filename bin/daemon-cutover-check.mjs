#!/usr/bin/env node
// The broker cutover's drain gate (docs/messaging-broker.md, "Cutover"), run on
// each daemon machine. Read-only: it opens the daemon's record store read-only
// and probes the daemon's environment lock without taking it.
//
//   node bin/daemon-cutover-check.mjs old   the pre-broker daemon outbox, before
//                                           the daemon moves to the broker
//   node bin/daemon-cutover-check.mjs new   the broker buffer, before a rollback
//
// Exit 0 only when no daemon holds this environment's lock (the daemon is the
// only writer, so stopped is quiesced: nothing can arrive after the count) and
// no record is waiting. Anything else exits 1 and says what it found. A store
// that cannot be read is a refusal, never a zero: its records are not lost by
// this check, and nothing here deletes them.
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { CONFIG_DIR, getActiveEnvName, getMachineId } from '../shared/config.mjs'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { daemonSingletonLockPath, inspectSingletonLock } from '../agent-runtime/singleton-lock.mjs'

const STORES = {
  old: { file: suffix => `daemon-outbox${suffix}.sqlite`, table: 'daemon_outbox', pending: 'dead_lettered_at IS NULL', kind: 'type', at: 'created_at' },
  new: { file: suffix => `daemon-broker-buffer${suffix}.sqlite`, table: 'broker_buffer', pending: '1 = 1', kind: 'subject', at: 'created_at' },
}

export function cutoverCheck({ which, configDir, envName, machineId, observedAt = new Date().toISOString() }) {
  const store = STORES[which]
  if (!store) throw new Error(`usage: daemon-cutover-check.mjs old|new (got ${JSON.stringify(which)})`)
  const file = path.join(configDir, store.file(daemonStateSuffix(envName)))
  const lockPath = daemonSingletonLockPath({ configDir, origin: `${machineId}:${envName}` })
  const lock = inspectSingletonLock({ lockPath })
  const report = { which, observedAt, environment: `${machineId}:${envName}`, file, lockPath, daemonRunning: lock.held, holder: lock.held ? lock.holder : null }
  if (!fs.existsSync(file)) return { ...report, ok: !lock.held, pending: 0, store: 'absent' }
  let db
  try {
    db = new Database(file, { readonly: true, fileMustExist: true })
    const pending = db.prepare(`SELECT COUNT(*) AS c FROM ${store.table} WHERE ${store.pending}`).get().c
    const oldest = pending ? db.prepare(`SELECT ${store.kind} AS kind, ${store.at} AS at FROM ${store.table} WHERE ${store.pending} ORDER BY ${store.at} LIMIT 1`).get() : null
    return { ...report, ok: !lock.held && pending === 0, pending, oldest, store: 'read' }
  } catch (error) {
    return { ...report, ok: false, pending: null, store: `unreadable: ${error.message}` }
  } finally {
    db?.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = cutoverCheck({ which: process.argv[2], configDir: CONFIG_DIR, envName: getActiveEnvName(), machineId: getMachineId() })
  const lines = [
    `${report.ok ? 'OK' : 'REFUSED'}: ${report.which === 'old' ? 'pre-broker outbox' : 'broker buffer'} for ${report.environment}, observed ${report.observedAt}`,
    `  store ${report.file}: ${report.store}${report.pending == null ? '' : `, ${report.pending} record(s) waiting`}${report.oldest ? `; oldest ${report.oldest.kind} from ${report.oldest.at}` : ''}`,
    `  daemon ${report.daemonRunning ? `RUNNING (lock ${report.lockPath} held by pid ${report.holder?.pid ?? '?'}, install ${report.holder?.installPath ?? '?'})` : `stopped (lock ${report.lockPath} free)`}`,
  ]
  if (!report.ok) lines.push('  The store is left as it is.')
  console.log(lines.join('\n'))
  process.exit(report.ok ? 0 : 1)
}
