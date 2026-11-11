#!/usr/bin/env node
// One-off repair: remove a tmux session reference from identities that no
// longer run in that session, in both the daemon ledger (permission_grants)
// and the mint store (daemon_mints.process_state), and set their local retired
// flag, so their kill and wake routes cannot reach the process that does run
// there. The procedure is clear-stale-session-references.md beside this file.
//
// Every expected row comes from an input file the operator supplies; nothing
// deployment-specific is in this source. Each mode exits non-zero, naming what
// did not match, on any difference from what the input and image say.
//
//   check   <input.json>                              read-only precondition
//   observe <input.json> <out.json>                   read-only record of the running processes
//   apply   <input.json> <image.json>                 writes the image, then both stores
//   restore <input.json> <image.json>                 only while the jobs are stopped
//   after   <input.json> <image.json> <observe.json> [--jobs]   read-only post-check
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const fail = message => { throw new Error(message) }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// input: { ledgerPath, mintPath, sessions: [...], stale: [{fleetId, mintId, session, daemonKey}],
//          bots: [{fleetId, mintId, session, daemonKey, pidFile, heartbeatFile}],
//          jobs: [{target, plist, processPattern}], daemonLog }
export function readInput(file) {
  const input = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const key of ['ledgerPath', 'mintPath', 'sessions', 'stale', 'bots']) if (!input[key]) fail(`input ${file} has no ${key}`)
  for (const row of [...input.stale, ...input.bots]) {
    for (const key of ['fleetId', 'mintId', 'session', 'daemonKey']) if (!row[key]) fail(`input row ${JSON.stringify(row)} has no ${key}`)
  }
  return input
}

export function open(file, readonly) {
  const db = new Database(file, { readonly, fileMustExist: true })
  db.pragma('busy_timeout = 5000')
  return db
}

const ledgerRow = (db, id) => db.prepare('SELECT * FROM permission_grants WHERE id = ?').get(id) || null
const mintRow = (db, mintId) => db.prepare('SELECT * FROM daemon_mints WHERE mint_id = ?').get(mintId) || null

// Every row in either store naming one of the sessions, dead or not, any key.
export function census(ledger, mints, sessions) {
  const holes = sessions.map(() => '?').join(',')
  return {
    ledger: ledger.prepare(`SELECT id FROM permission_grants WHERE tmux_session IN (${holes}) ORDER BY id`).all(...sessions).map(r => r.id),
    mints: mints.prepare(`SELECT fleet_id FROM daemon_mints WHERE json_extract(process_state, '$.tmux_session') IN (${holes}) ORDER BY fleet_id`).all(...sessions).map(r => r.fleet_id),
  }
}

// Each expected row, in both stores, says exactly what the input says: the
// ledger row's session and daemon key, and the mint record's fleet id,
// session and daemon key. Stale rows are not yet retired.
export function assertPreImage(ledger, mints, input) {
  const expected = [...input.stale, ...input.bots]
  const ids = expected.map(x => x.fleetId).sort()
  const now = census(ledger, mints, input.sessions)
  if (!same(now.ledger, ids)) fail(`ledger names the sessions on ${now.ledger.join(', ')}; expected ${ids.join(', ')}`)
  if (!same([...now.mints].sort(), ids)) fail(`mint store names the sessions on ${now.mints.join(', ')}; expected ${ids.join(', ')}`)
  for (const x of expected) {
    const lr = ledgerRow(ledger, x.fleetId) || fail(`ledger has no row ${x.fleetId}`)
    if (lr.tmux_session !== x.session) fail(`${x.fleetId} ledger session ${lr.tmux_session}, expected ${x.session}`)
    if (lr.daemon_key !== x.daemonKey) fail(`${x.fleetId} ledger daemon key ${lr.daemon_key}, expected ${x.daemonKey}`)
    const mr = mintRow(mints, x.mintId) || fail(`mint store has no row ${x.mintId}`)
    if (mr.fleet_id !== x.fleetId) fail(`mint ${x.mintId} belongs to ${mr.fleet_id}, expected ${x.fleetId}`)
    const state = JSON.parse(mr.process_state)
    if (state.tmux_session !== x.session) fail(`${x.mintId} mint session ${state.tmux_session}, expected ${x.session}`)
    if (state.daemon_key !== x.daemonKey) fail(`${x.mintId} mint daemon key ${state.daemon_key}, expected ${x.daemonKey}`)
    if (input.stale.includes(x) && state.retired) fail(`${x.mintId} is already locally retired`)
  }
}

export function afterProcessState(before) {
  const state = JSON.parse(before)
  delete state.tmux_session
  state.retired = true
  return JSON.stringify(state)
}

// The complete rows, before and as the edit leaves them, for the stale nine,
// and the complete rows of the bots, which must never change.
function buildImage(ledger, mints, input, inputFile) {
  return {
    takenAt: new Date().toISOString(),
    input: { file: path.resolve(inputFile), content: input },
    stale: input.stale.map(x => {
      const lr = ledgerRow(ledger, x.fleetId)
      const mr = mintRow(mints, x.mintId)
      return {
        ...x,
        ledgerBefore: lr,
        ledgerAfter: { ...lr, tmux_session: null },
        mintBefore: mr,
        mintAfter: { ...mr, process_state: afterProcessState(mr.process_state) },
      }
    }),
    bots: input.bots.map(x => ({ ...x, ledger: ledgerRow(ledger, x.fleetId), mint: mintRow(mints, x.mintId) })),
  }
}

// The image belongs to this input and these stores, and holds every row.
export function readImage(file, input) {
  const image = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!same(image.input?.content, input)) fail(`${file} was written for a different input`)
  if (image.stale?.length !== input.stale.length || image.bots?.length !== input.bots.length) fail(`${file} does not hold every row`)
  for (const [i, x] of input.stale.entries()) {
    const row = image.stale[i]
    if (row.fleetId !== x.fleetId || row.mintId !== x.mintId) fail(`${file} row ${i} is ${row.fleetId}/${row.mintId}, expected ${x.fleetId}/${x.mintId}`)
    if (row.ledgerBefore?.id !== x.fleetId || row.mintBefore?.mint_id !== x.mintId || row.mintBefore?.fleet_id !== x.fleetId) fail(`${file} has a wrong before-row for ${x.fleetId}`)
  }
  return image
}

function assertBotsUnchanged(ledger, mints, image) {
  for (const bot of image.bots) {
    if (!same(ledgerRow(ledger, bot.fleetId), bot.ledger)) fail(`${bot.fleetId} ledger row changed`)
    if (!same(mintRow(mints, bot.mintId), bot.mint)) fail(`${bot.mintId} mint record changed`)
  }
}

// Every stale row, in both stores, is exactly the image's after-row; no
// identity but a bot names a session; the bots are unchanged.
export function assertAfterImage(ledger, mints, image, input) {
  for (const x of image.stale) {
    if (!same(ledgerRow(ledger, x.fleetId), x.ledgerAfter)) fail(`${x.fleetId} ledger row is not the after-image`)
    const mr = mintRow(mints, x.mintId)
    if (!same(mr, x.mintAfter)) fail(`${x.mintId} mint record is not the after-image`)
    const state = JSON.parse(mr.process_state)
    if ('tmux_session' in state || state.retired !== true) fail(`${x.mintId} still has a session or is not retired`)
  }
  const now = census(ledger, mints, input.sessions)
  const bots = input.bots.map(b => b.fleetId).sort()
  if (!same(now.ledger, bots)) fail(`ledger names the sessions on ${now.ledger.join(', ')}`)
  if (!same([...now.mints].sort(), bots)) fail(`mint store names the sessions on ${now.mints.join(', ')}`)
  assertBotsUnchanged(ledger, mints, image)
}

function commitBoth(ledger, mints, label) {
  ledger.prepare('COMMIT').run()
  try {
    mints.prepare('COMMIT').run()
  } catch (error) {
    const rollback = rollbackBoth(ledger, mints)
    const err = new Error(`${label}: PARTIAL - the ledger committed and the mint store did not (${error.message})${rollback}. Keep the jobs stopped; inspect both stores against the image.`)
    err.partial = true
    throw err
  }
}

// Rolls back whichever store is still in a transaction. A rollback that fails
// is reported in the caller's message, never dropped.
function rollbackBoth(ledger, mints) {
  const failures = []
  for (const [name, db] of [['ledger', ledger], ['mint store', mints]]) {
    try {
      if (db.inTransaction) db.prepare('ROLLBACK').run()
    } catch (error) {
      failures.push(`${name} rollback failed: ${error.message}`)
    }
  }
  return failures.length ? `; ${failures.join('; ')}` : ''
}

export function apply(input, inputFile, imageFile, { openDb = open } = {}) {
  const ledger = openDb(input.ledgerPath, false), mints = openDb(input.mintPath, false)
  try {
    ledger.prepare('BEGIN IMMEDIATE').run()
    mints.prepare('BEGIN IMMEDIATE').run()
    assertPreImage(ledger, mints, input)
    if (fs.existsSync(imageFile)) fail(`${imageFile} exists; refusing to overwrite an image`)
    const image = buildImage(ledger, mints, input, inputFile)
    fs.writeFileSync(imageFile, `${JSON.stringify(image, null, 2)}\n`, { flag: 'wx' })
    readImage(imageFile, input)
    const clearLedger = ledger.prepare('UPDATE permission_grants SET tmux_session = NULL WHERE id = ? AND tmux_session = ? AND daemon_key = ?')
    const setMint = mints.prepare('UPDATE daemon_mints SET process_state = ? WHERE mint_id = ? AND fleet_id = ? AND process_state = ?')
    let l = 0, m = 0
    for (const x of image.stale) {
      l += clearLedger.run(x.fleetId, x.session, x.daemonKey).changes
      m += setMint.run(x.mintAfter.process_state, x.mintId, x.fleetId, x.mintBefore.process_state).changes
    }
    if (l !== image.stale.length) fail(`ledger update changed ${l} rows, expected ${image.stale.length}`)
    if (m !== image.stale.length) fail(`mint update changed ${m} rows, expected ${image.stale.length}`)
    assertAfterImage(ledger, mints, image, input)
    commitBoth(ledger, mints, 'apply')
    return { ledger: l, mints: m }
  } catch (error) {
    if (!error.partial) error.message += rollbackBoth(ledger, mints)
    throw error
  } finally {
    ledger.close(); mints.close()
  }
}

// Puts the before-rows back. Each stale row in each store must be exactly its
// before-row or its after-row, so a restore can be repeated after a partial
// one; any other value means something wrote since, and nothing is changed.
export function restore(input, imageFile, { openDb = open } = {}) {
  const image = readImage(imageFile, input)
  const ledger = openDb(input.ledgerPath, false), mints = openDb(input.mintPath, false)
  try {
    ledger.prepare('BEGIN IMMEDIATE').run()
    mints.prepare('BEGIN IMMEDIATE').run()
    assertBotsUnchanged(ledger, mints, image)
    let l = 0, m = 0
    for (const x of image.stale) {
      const lr = ledgerRow(ledger, x.fleetId)
      if (same(lr, x.ledgerAfter)) l += ledger.prepare('UPDATE permission_grants SET tmux_session = ? WHERE id = ? AND tmux_session IS NULL').run(x.ledgerBefore.tmux_session, x.fleetId).changes
      else if (!same(lr, x.ledgerBefore)) fail(`${x.fleetId} ledger row is neither its before- nor its after-image`)
      const mr = mintRow(mints, x.mintId)
      if (same(mr, x.mintAfter)) m += mints.prepare('UPDATE daemon_mints SET process_state = ? WHERE mint_id = ? AND process_state = ?').run(x.mintBefore.process_state, x.mintId, x.mintAfter.process_state).changes
      else if (!same(mr, x.mintBefore)) fail(`${x.mintId} mint record is neither its before- nor its after-image`)
    }
    for (const x of image.stale) {
      if (!same(ledgerRow(ledger, x.fleetId), x.ledgerBefore)) fail(`${x.fleetId} ledger row is not its before-image after the restore`)
      if (!same(mintRow(mints, x.mintId), x.mintBefore)) fail(`${x.mintId} mint record is not its before-image after the restore`)
    }
    assertPreImage(ledger, mints, input)
    commitBoth(ledger, mints, 'restore')
    return { ledger: l, mints: m }
  } catch (error) {
    if (!error.partial) error.message += rollbackBoth(ledger, mints)
    throw error
  } finally {
    ledger.close(); mints.close()
  }
}

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' })

// The bots as they run now. Each session must exist, have panes in every
// window, and each pane's process must be alive and declare its bot's own
// FLEET_ID; a missing observation is a failure, not an empty record.
export function observe(input, exec = run) {
  const out = { at: new Date().toISOString(), sessions: {}, extraSessions: [], heartbeats: {}, pidFiles: {} }
  const live = exec('tmux', ['ls', '-F', '#{session_name} #{session_id}']).trim().split('\n').map(line => line.split(' '))
  for (const bot of input.bots) {
    const found = live.find(([name]) => name === bot.session) || fail(`tmux session ${bot.session} does not exist`)
    const panes = exec('tmux', ['list-panes', '-s', '-t', `=${bot.session}`, '-F', '#{window_id} #{pane_id} #{pane_pid}']).trim().split('\n').filter(Boolean)
    if (!panes.length) fail(`tmux session ${bot.session} has no panes`)
    out.sessions[bot.session] = { sessionId: found[1], panes: panes.map(line => {
      const [windowId, paneId, pid] = line.split(' ')
      const started = exec('ps', ['-o', 'lstart=', '-p', pid]).trim() || fail(`pane ${paneId} process ${pid} is not running`)
      const env = exec('ps', ['-E', '-o', 'command=', '-p', pid])
      const fleetId = (env.match(/(?:^|\s)FLEET_ID=(\S+)/) || [])[1] || fail(`pane ${paneId} process ${pid} declares no FLEET_ID`)
      if (fleetId !== bot.fleetId) fail(`pane ${paneId} process ${pid} in ${bot.session} declares ${fleetId}, expected ${bot.fleetId}`)
      return { windowId, paneId, pid, started, fleetId }
    }) }
    if (bot.pidFile) {
      const pid = fs.readFileSync(bot.pidFile, 'utf8').trim()
      if (!out.sessions[bot.session].panes.some(p => p.pid === pid)) fail(`${bot.pidFile} names ${pid}, which is not a pane process of ${bot.session}`)
      out.pidFiles[bot.session] = pid
    }
    if (bot.heartbeatFile) {
      const last = JSON.parse(fs.readFileSync(bot.heartbeatFile, 'utf8').trim().split('\n').at(-1))
      const age = Date.now() - Date.parse(last.ts)
      if (!(age >= 0 && age < 5 * 60_000)) fail(`${bot.heartbeatFile} is ${Math.round(age / 1000)} s old`)
      out.heartbeats[bot.session] = last.ts
    }
  }
  const prefixes = input.bots.map(b => `${b.session}-`)
  out.extraSessions = live.map(([name]) => name).filter(name => prefixes.some(p => name.startsWith(p)))
  if (out.extraSessions.length) fail(`extra sessions beside the bots: ${out.extraSessions.join(', ')}`)
  return out
}

// The bots are the same processes as before: same sessions, windows, panes,
// pids and start times. Heartbeat times are expected to move.
export function assertSameProcesses(before, now) {
  for (const session of Object.keys(before.sessions)) {
    if (!same(now.sessions[session], before.sessions[session])) fail(`${session} changed: ${JSON.stringify(now.sessions[session])}`)
  }
  if (!same(Object.keys(now.sessions).sort(), Object.keys(before.sessions).sort())) fail('the observed sessions differ')
}

// Both jobs are loaded, running their own process, and the daemon logged it
// ready after this start.
export function assertJobsRunning(input, startedAfter, exec = run) {
  for (const job of input.jobs || []) {
    const printed = exec('launchctl', ['print', job.target])
    const pid = (printed.match(/\n\s*pid = (\d+)/) || [])[1] || fail(`${job.target} has no running pid`)
    const command = exec('ps', ['-o', 'command=', '-p', pid]).trim()
    if (!command.includes(job.processPattern)) fail(`${job.target} pid ${pid} runs "${command}", expected ${job.processPattern}`)
    if (job.readyLine) {
      const log = fs.readFileSync(input.daemonLog, 'utf8')
      const ready = log.split('\n').filter(line => line.includes(`${job.readyLine}${pid} `) && line.slice(0, 24) >= startedAfter)
      if (!ready.length) fail(`${job.target} pid ${pid} has not logged "${job.readyLine}${pid}" since ${startedAfter}`)
    }
  }
}

function main(argv) {
  const [mode, inputFile, a, b, flag] = argv
  if (!mode || !inputFile) fail('usage: clear-stale-session-references.mjs check|observe|apply|restore|after <input.json> [...]')
  const input = readInput(inputFile)
  if (mode === 'check') {
    const ledger = open(input.ledgerPath, true), mints = open(input.mintPath, true)
    try { assertPreImage(ledger, mints, input) } finally { ledger.close(); mints.close() }
    return `check: every expected row matches the input (${input.stale.length} stale, ${input.bots.length} bots)`
  }
  if (mode === 'observe') {
    if (!a) fail('observe needs an output file')
    fs.writeFileSync(a, `${JSON.stringify(observe(input), null, 2)}\n`, { flag: 'wx' })
    return `observe: written ${a}`
  }
  if (mode === 'apply') {
    if (!a) fail('apply needs an image file')
    const r = apply(input, inputFile, a)
    return `apply: committed both stores; ${r.ledger} ledger rows and ${r.mints} mint records now match the after-image; image ${a}`
  }
  if (mode === 'restore') {
    if (!a) fail('restore needs the image file')
    const r = restore(input, a)
    return `restore: committed both stores; ${r.ledger} ledger rows and ${r.mints} mint records put back; every row matches its before-image`
  }
  if (mode === 'after') {
    if (!a || !b) fail('after needs the image file and the before-observe file')
    const image = readImage(a, input)
    const ledger = open(input.ledgerPath, true), mints = open(input.mintPath, true)
    try { assertAfterImage(ledger, mints, image, input) } finally { ledger.close(); mints.close() }
    assertSameProcesses(JSON.parse(fs.readFileSync(b, 'utf8')), observe(input))
    if (flag === '--jobs') assertJobsRunning(input, image.takenAt)
    return `after: every stale row matches its after-image; only the bots name their sessions; the bots are the same processes${flag === '--jobs' ? '; both jobs are running and the daemon logged ready' : ''}`
  }
  fail(`unknown mode ${mode}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(main(process.argv.slice(2)))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
