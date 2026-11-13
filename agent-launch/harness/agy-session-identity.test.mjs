import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as sqlite from 'node:sqlite'
import Database from 'better-sqlite3'
import { resolveLiveSessionIdentity } from './agy.mjs'
import {
  agySessionIdFromPath,
  inspectAgyConversationOwner,
  parseAgyLsofOutput,
} from '../../agent-runtime/agy-session-identity.mjs'
import { resolveTranscript } from '../../agent-runtime/resolve-transcript.mjs'

function writeTranscriptJsonl(home, convId, lines) {
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'transcript.jsonl')
  writeFileSync(file, `${lines.map(l => typeof l === 'string' ? l : JSON.stringify(l)).join('\n')}\n`)
  return file
}

function writeSummariesDb(home, cwd, entries) {
  const dbFile = path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
  mkdirSync(path.dirname(dbFile), { recursive: true })
  const db = new sqlite.DatabaseSync(dbFile)
  db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text, workspace_uris text NOT NULL, last_modified_time datetime NOT NULL)')
  const stmt = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
  for (const { convId, modifiedAt = '2026-11-12T18:00:05.000Z', workspace = cwd } of entries) {
    stmt.get(convId, JSON.stringify([`file://${workspace}`]), modifiedAt)
  }
  db.close()
  return dbFile
}

test('3 concurrent agy agents in the same cwd each resolve their own PID-held presence lock despite last_conversations.json overwrite', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-id-home-'))
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-id-cwd-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })

  const conv1 = '11111111-1111-4111-8111-111111111111'
  const conv2 = '22222222-2222-4222-8222-222222222222'
  const conv3 = '33333333-3333-4333-8333-333333333333'

  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(cacheDir, { recursive: true })
  // Agent 3 launched last and overwrote last_conversations.json[cwd] with conv3.
  const pointerFile = path.join(cacheDir, 'last_conversations.json')
  writeFileSync(pointerFile, JSON.stringify({ [cwd]: conv3 }))

  const dbFile = writeSummariesDb(home, cwd, [
    { convId: conv1 },
    { convId: conv2 },
    { convId: conv3 },
  ])

  writeTranscriptJsonl(home, conv1, [
    { step_index: 0, type: 'USER_INPUT', content: 'Your name: "argon-worker-1"' },
  ])
  writeTranscriptJsonl(home, conv2, [
    { step_index: 0, type: 'USER_INPUT', content: 'Your name: "argon-worker-2"' },
  ])
  writeTranscriptJsonl(home, conv3, [
    { step_index: 0, type: 'USER_INPUT', content: 'Your name: "argon-worker-3"' },
  ])

  const panePidBySession = {
    'fleet-agy-1': '4101\n',
    'fleet-agy-2': '4102\n',
    'fleet-agy-3': '4103\n',
  }
  const psSnapshot = [
    ' 4101     1 zsh',
    ' 5101  4101 /Users/skip/.local/bin/agy --model gemini-3.1-pro-high',
    ' 4102     1 zsh',
    ' 5102  4102 /Users/skip/.local/bin/agy --model gemini-3.1-pro-high',
    ' 4103     1 zsh',
    ' 5103  4103 /Users/skip/.local/bin/agy --model gemini-3.1-pro-high',
  ].join('\n')

  const lsofSnapshot = [
    'p5101',
    'f21',
    'au',
    `n${home}/.gemini/antigravity-cli/presence/${conv1}.lock`,
    'p5102',
    'f21',
    'au',
    `n${home}/.gemini/antigravity-cli/presence/${conv2}.lock`,
    'p5103',
    'f21',
    'au',
    `n${home}/.gemini/antigravity-cli/presence/${conv3}.lock`,
  ].join('\n')

  const execFile = async (command, args) => {
    if (command === 'tmux') {
      const target = args[args.indexOf('-t') + 1]
      const session = target.replace(/^=/, '').replace(/:.*$/, '')
      return { stdout: panePidBySession[session] || '' }
    }
    if (command === 'ps') return { stdout: psSnapshot }
    if (command === 'lsof') return { stdout: lsofSnapshot }
    throw new Error(`unexpected command: ${command}`)
  }

  const launchAt = '2026-11-12T18:00:00.000Z'
  const id1 = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:1111', friendly_name: 'argon-worker-1', cwd, registered_at: launchAt },
    tmuxSession: 'fleet-agy-1',
    _deps: { execFile, home, lastConversationsPath: pointerFile, summariesDbPath: dbFile, sqlite },
  })
  const id2 = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:2222', friendly_name: 'argon-worker-2', cwd, registered_at: launchAt },
    tmuxSession: 'fleet-agy-2',
    _deps: { execFile, home, lastConversationsPath: pointerFile, summariesDbPath: dbFile, sqlite },
  })
  const id3 = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:3333', friendly_name: 'argon-worker-3', cwd, registered_at: launchAt },
    tmuxSession: 'fleet-agy-3',
    _deps: { execFile, home, lastConversationsPath: pointerFile, summariesDbPath: dbFile, sqlite },
  })

  assert.equal(id1?.sessionId, conv1, 'worker 1 binds its own presence/<uuid>.lock, not worker 3 pointer')
  assert.equal(id2?.sessionId, conv2, 'worker 2 binds its own presence/<uuid>.lock, not worker 3 pointer')
  assert.equal(id3?.sessionId, conv3, 'worker 3 binds its own presence/<uuid>.lock')
})

test('resolveLiveSessionIdentity refuses last_conversations.json[cwd] when held by another PID, claimed in ledger, or owned by another seat', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-id-refuse-home-'))
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-id-refuse-cwd-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })

  const conv3 = '33333333-3333-4333-8333-333333333333'
  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(cacheDir, { recursive: true })
  const pointerFile = path.join(cacheDir, 'last_conversations.json')
  writeFileSync(pointerFile, JSON.stringify({ [cwd]: conv3 }))
  const dbFile = writeSummariesDb(home, cwd, [{ convId: conv3 }])

  writeTranscriptJsonl(home, conv3, [
    { step_index: 0, type: 'USER_INPUT', content: 'STANDBY42' },
    {
      step_index: 7,
      type: 'CORTEX_STEP_TYPE_MCP_TOOL',
      content: 'TLDA_LOGIN_MARKER {"type":"tlda-login-marker","fleet_id":"fleet:3333","friendly_name":"argon-worker-3"}\nLogged in fleet:3333\nYour name: "argon-worker-3"',
    },
  ])

  // Case 1: Worker 1 has no open lock yet while Worker 3's PID 5103 holds conv3.lock.
  const execHeldByOtherPid = async (command) => {
    if (command === 'tmux') return { stdout: '4101\n' }
    if (command === 'ps') {
      return {
        stdout: [
          ' 4101     1 zsh',
          ' 5101  4101 /Users/skip/.local/bin/agy --model gemini-3.1-pro-high',
          ' 4103     1 zsh',
          ' 5103  4103 /Users/skip/.local/bin/agy --model gemini-3.1-pro-high',
        ].join('\n'),
      }
    }
    if (command === 'lsof') {
      return {
        stdout: [
          'p5103',
          'f21',
          'au',
          `n${home}/.gemini/antigravity-cli/presence/${conv3}.lock`,
        ].join('\n'),
      }
    }
    throw new Error(`unexpected ${command}`)
  }

  const heldResult = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:1111', friendly_name: 'argon-worker-1', cwd, registered_at: '2026-11-12T18:00:00.000Z' },
    tmuxSession: 'fleet-agy-1',
    diagnose: true,
    _deps: { execFile: execHeldByOtherPid, home, lastConversationsPath: pointerFile, summariesDbPath: dbFile, sqlite },
  })
  assert.equal(heldResult.sessionId, null)
  assert.equal(heldResult.failureStage, 'claimed')

  // Case 2: Even if Worker 3's process is not in lsof, Worker 1 refuses conv3 because conv3's login transcript belongs to argon-worker-3.
  const execSingleNoLock = async (command) => {
    if (command === 'tmux') return { stdout: '4101\n' }
    if (command === 'ps') return { stdout: ' 4101     1 zsh\n 5101  4101 /Users/skip/.local/bin/agy --model gemini-3.1-pro-high\n' }
    if (command === 'lsof') return { stdout: '' }
    throw new Error(`unexpected ${command}`)
  }

  const ownerMismatch = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:1111', friendly_name: 'argon-worker-1', cwd, registered_at: '2026-11-12T18:00:00.000Z' },
    tmuxSession: 'fleet-agy-1',
    diagnose: true,
    _deps: { execFile: execSingleNoLock, home, lastConversationsPath: pointerFile, summariesDbPath: dbFile, sqlite },
  })
  assert.equal(ownerMismatch.sessionId, null)
  assert.equal(ownerMismatch.failureStage, 'owner')

  // Positive control: Worker 3 (whose login marker matches conv3) resolves conv3 on the fallback path when no other PID claims it.
  const ownerVerified = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:3333', friendly_name: 'argon-worker-3', cwd, registered_at: '2026-11-12T18:00:00.000Z' },
    tmuxSession: 'fleet-agy-3',
    diagnose: true,
    _deps: { execFile: execSingleNoLock, home, lastConversationsPath: pointerFile, summariesDbPath: dbFile, sqlite },
  })
  assert.equal(ownerVerified.sessionId, conv3)

  // Case 3: Claimed in ledger (`claimedSessionIds`) is also refused even if owner is unclaimed.
  const unclaimedConv = '44444444-4444-4444-8444-444444444444'
  writeFileSync(pointerFile, JSON.stringify({ [cwd]: unclaimedConv }))
  writeSummariesDb(home, cwd, [{ convId: unclaimedConv }])
  const ledgerClaimed = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:1111', friendly_name: 'argon-worker-1', cwd, registered_at: '2026-11-12T18:00:00.000Z' },
    claimedSessionIds: [unclaimedConv],
    tmuxSession: 'fleet-agy-1',
    diagnose: true,
    _deps: { execFile: execSingleNoLock, home, lastConversationsPath: pointerFile, summariesDbPath: dbFile, sqlite },
  })
  assert.equal(ledgerClaimed.sessionId, null)
  assert.equal(ledgerClaimed.failureStage, 'claimed')
})

test('inspectAgyConversationOwner reads sqlite conversations/<uuid>.db when transcript.jsonl is absent', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-owner-db-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const convId = '55555555-5555-4555-8555-555555555555'
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(convDir, { recursive: true })
  const db = new Database(path.join(convDir, `${convId}.db`))
  db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
    0,
    14,
    3,
    Buffer.from('kickoff header --- Logged in fleet:5555aaaa\nYour name: "carbon-seat-5"', 'utf8'),
  )
  db.close()

  const match = inspectAgyConversationOwner(convId, {
    home,
    agent: { id: 'fleet:5555aaaa', friendly_name: 'carbon-seat-5' },
  })
  assert.equal(match.status, 'verified')

  const mismatch = inspectAgyConversationOwner(convId, {
    home,
    agent: { id: 'fleet:9999bbbb', friendly_name: 'other-seat' },
  })
  assert.equal(mismatch.status, 'mismatch')
  assert.equal(mismatch.reason, 'name-mismatch')
})

test('resolveTranscript for kind=agy binds open presence/<uuid>.lock and refuses mismatched owner', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-resolve-transcript-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const conv1 = 'aaaaaaaa-1111-4111-8111-111111111111'
  const lockPath = `${home}/.gemini/antigravity-cli/presence/${conv1}.lock`
  assert.equal(agySessionIdFromPath(lockPath), conv1)

  const parsed = parseAgyLsofOutput(`p5101\nf21\nau\nn${lockPath}\n`)
  assert.deepEqual(parsed.locksByPid.get('5101'), [conv1])

  const found = await resolveTranscript({
    pid: 5101,
    kind: 'agy',
    agent: { id: 'fleet:1111', friendly_name: 'argon-worker-1' },
    findOpenTranscript: async (_pid, isTranscriptPath, accept) => {
      return isTranscriptPath(lockPath) && accept(lockPath) ? lockPath : null
    },
  })
  assert.equal(found, lockPath)
})
