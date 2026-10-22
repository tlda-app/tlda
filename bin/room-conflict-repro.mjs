#!/usr/bin/env node
// Type into the live source room the way the browser editor does — same
// WebSocket, same Yjs document, same server code — with nobody else editing,
// and record every status the room sends back.
//
// Real testing server, real checkout-linked project (a disposable copy of the
// course's concentration chapter), real machine daemon. The only thing that is
// not a browser here is where the keystrokes come from.
//
//   node repro-room-socket.mjs [--bursts 8] [--gap 6000]
import { WebSocket } from 'ws'
import * as Y from 'yjs'
import { execFileSync } from 'child_process'

const env = (name, fallback) => process.env[name] || fallback
const PROJECT = env('REPRO_PROJECT', 'stale-editor-concentration-0330')
const FILE = env('REPRO_FILE', 'chapters/chapter-concentration.qmd')
const CHECKOUT = env('REPRO_CHECKOUT', '/private/tmp/stale-editor-concentration-0330')
const SERVER = env('REPRO_SERVER', 'https://tlda.cormorant-matrix.ts.net')

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : Number(process.argv[index + 1])
}
const BURSTS = arg('bursts', 8)
const GAP_MS = arg('gap', 6000)

const sleep = ms => new Promise(r => setTimeout(r, ms))
const git = args => { try { return execFileSync('git', ['-C', CHECKOUT, ...args], { encoding: 'utf8' }).trim() } catch (e) { return `git failed: ${e.message}` } }
const b64 = update => Buffer.from(update).toString('base64')
const un64 = value => new Uint8Array(Buffer.from(value, 'base64'))

const url = `${SERVER.replace('https:', 'wss:').replace('http:', 'ws:')}/source-sync/${encodeURIComponent(PROJECT)}/${encodeURIComponent(FILE)}`
const ws = new WebSocket(url, { rejectUnauthorized: false })
const ydoc = new Y.Doc()
const ytext = ydoc.getText('source')

const statuses = []
let synced = false
let revision = null

ydoc.on('update', (update, origin) => {
  if (origin === 'room') return
  ws.send(JSON.stringify({ type: 'update', update: b64(update) }))
})

ws.on('message', data => {
  let message
  try { message = JSON.parse(String(data)) } catch { return }
  if (message.type === 'sync') {
    Y.applyUpdate(ydoc, un64(message.update), 'room')
    revision = message.sourceRevision
    synced = true
    console.log(`sync: ${ytext.length} chars, revision ${String(revision).slice(0, 7)}, blocked=${message.blocked}`)
  } else if (message.type === 'update') {
    Y.applyUpdate(ydoc, un64(message.update), 'room')
  } else if (message.type === 'status') {
    statuses.push({ at: new Date().toISOString().slice(11, 19), status: message.status, error: message.error || null, revision: String(message.sourceRevision || '').slice(0, 7) })
    console.log(`  status ${message.status}${message.error ? ` — ${message.error}` : ''}`)
  } else if (message.type === 'error') {
    console.log(`  room error — ${message.message}`)
  }
})
ws.on('error', error => { console.error('socket error:', error.message); process.exit(1) })

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no sync in 60s')), 60_000)
  const poll = setInterval(() => { if (synced) { clearInterval(poll); clearTimeout(timer); resolve() } }, 200)
})

const startBranch = git(['rev-parse', 'HEAD'])
const startAccepted = await fetch(`${SERVER}/api/projects/${PROJECT}/source-head`).then(r => r.json()).then(j => j.revision)
console.log(`start: checkout HEAD ${startBranch.slice(0, 7)}, accepted head ${String(startAccepted).slice(0, 7)}\n`)

// Type at the end of the document, one clause per burst, flushing each time —
// exactly what the editor's idle boundary does.
const clauses = [
  '\n\nA sentence typed by one person, ',
  'with nobody else editing this file, ',
  'continues past its first comma, ',
  'and then a second clause, ',
  'and a third for good measure, ',
  'and a fourth, ',
  'and a fifth, ',
  'and that is the end of it.\n',
]
for (let index = 0; index < BURSTS; index += 1) {
  const clause = clauses[index % clauses.length]
  ytext.insert(ytext.length, clause)
  ws.send(JSON.stringify({ type: 'flush' }))
  console.log(`burst ${index + 1}: typed ${JSON.stringify(clause.trim().slice(0, 40))}`)
  await sleep(GAP_MS)
}

console.log('\nwaiting 30s for the room to settle...')
await sleep(30_000)

const endAccepted = await fetch(`${SERVER}/api/projects/${PROJECT}/source-head`).then(r => r.json()).then(j => j.revision)
const info = await fetch(`${SERVER}/api/projects/${PROJECT}`).then(r => r.json())
const served = await fetch(`${SERVER}/api/projects/${PROJECT}/source/${encodeURIComponent(FILE)}`).then(r => r.text())

console.log('\n--- status timeline ---')
for (const row of statuses) console.log(`${row.at} ${row.status}${row.error ? ` — ${row.error}` : ''} (rev ${row.revision})`)
const conflicts = statuses.filter(row => row.status === 'conflict').length
const errors = statuses.filter(row => row.status === 'error').length
console.log(`\nconflict statuses: ${conflicts}; error statuses: ${errors}; total: ${statuses.length}`)

console.log(`\naccepted head: ${String(startAccepted).slice(0, 7)} -> ${String(endAccepted).slice(0, 7)}`)
console.log(`room text ends: ${JSON.stringify(ytext.toString().slice(-90))}`)
console.log(`server text ends: ${JSON.stringify(served.slice(-90))}`)
console.log(`server text has every clause: ${clauses.slice(0, BURSTS).every(c => served.includes(c.trim()))}`)
console.log(`\nrefusals recorded: ${JSON.stringify(info.sourceSyncRefusals)}`)
console.log('\ncheckout commits during the run:')
console.log(git(['log', '--format=%h parent=%p %ci %s', `${startBranch}..HEAD`]) || '  (none)')
console.log('\nroom submissions in this repo, newest first — watch the parent:')
console.log(git(['log', '--all', '--format=%h parent=%p %ci %s', '--grep=room submission', '-10']))

ws.close()
process.exit(0)
