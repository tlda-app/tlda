/**
 * The write half and the launch wiring, exercised in-process against the real
 * branch code rather than a reimplementation of it.
 *
 * This is the proof route for the mint-time behaviour that cannot be reached
 * without deploying the daemon: it calls the same ensureModeAtMint() that
 * agent-launch/index.mjs calls, and the same claude buildCmd() that produces a
 * real launch command, with HOME pointed at a scratch directory so nothing
 * touches ~/.config/tlda.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureModeAtMint, ensureModesForLiveAgents, rebuildModeFiles, removeModeFiles, setModeForAgent, writeModeFile } from '../agent-launch/agent-mode-file.mjs'
import { readMode, readModeForEnv, modeFilePath, DEFAULT_MINT_MODE } from '../shared/agent-mode.mjs'
import { buildCmd } from '../agent-launch/harness/claude.mjs'

function scratchHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-mode-test-'))
  return { HOME: dir }
}

test('mint writes the default mode for both identities, because FLEET_ID may not exist yet', () => {
  const env = scratchHome()
  const out = ensureModeAtMint({ localAgentId: 'local:abc', fleetId: null, env })
  assert.equal(out.mode, DEFAULT_MINT_MODE)
  assert.equal(out.mode, 'write', 'the mint default is write')
  assert.deepEqual(out.written, ['local:abc'])
  // The freshly minted agent, which has only a local id in its environment,
  // must resolve a mode. This is the brick-on-mint case.
  const resolved = readModeForEnv({ env: { ...env, FLEET_LOCAL_ID: 'local:abc' } })
  assert.equal(resolved.fault, undefined)
  assert.equal(resolved.mode, 'write')
})

test('both identities get a file when both are known, so a UI change keyed on the fleet id is readable', () => {
  const env = scratchHome()
  const out = ensureModeAtMint({ localAgentId: 'local:abc', fleetId: 'fleet:abc', env })
  assert.deepEqual(out.written.sort(), ['fleet:abc', 'local:abc'])
  for (const id of ['fleet:abc', 'local:abc']) {
    assert.equal(readMode(id, { env }).mode, 'write')
  }
})

test('an existing mode is kept, so a wake cannot promote an agent out of Talk', () => {
  const env = scratchHome()
  writeModeFile({ id: 'fleet:abc', mode: 'talk', setBy: 'skip', env })
  const out = ensureModeAtMint({ localAgentId: 'local:abc', fleetId: 'fleet:abc', env })
  assert.equal(out.mode, 'talk', 'the existing mode wins over the mint default')
  assert.deepEqual(out.kept, ['fleet:abc'])
  // And the other identity is synced to it rather than defaulted to write,
  // which would leave the two names disagreeing about the same agent.
  assert.equal(readMode('local:abc', { env }).mode, 'talk')
})

test('the daemon rebuild writes from the server rows, which are the authority', () => {
  const env = scratchHome()
  const outcome = rebuildModeFiles([
    { fleetId: 'fleet:one', localAgentId: 'local:one', mode: 'look', revision: 7 },
    { fleetId: 'fleet:two', mode: 'talk', revision: 2 },
  ], { env })
  assert.ok(outcome.every(r => r.ok), JSON.stringify(outcome))
  assert.equal(readMode('fleet:one', { env }).mode, 'look')
  assert.equal(readMode('local:one', { env }).mode, 'look')
  assert.equal(readMode('fleet:two', { env }).mode, 'talk')
  assert.equal(readMode('fleet:one', { env }).revision, 7)
})

test('a write refuses an unrecognised mode rather than storing it for the hook to reject later', () => {
  const env = scratchHome()
  assert.throws(() => writeModeFile({ id: 'fleet:abc', mode: 'superuser', env }), /refusing to write mode/)
  assert.equal(readMode('fleet:abc', { env }).fault, 'missing')
})

test('a broken file is a fault on that identity, not silently skipped for another', () => {
  const env = scratchHome()
  ensureModeAtMint({ localAgentId: 'local:abc', fleetId: 'fleet:abc', env })
  fs.writeFileSync(modeFilePath('fleet:abc', env), 'not json')
  const resolved = readModeForEnv({ env: { ...env, FLEET_ID: 'fleet:abc', FLEET_LOCAL_ID: 'local:abc' } })
  assert.equal(resolved.fault, 'malformed', 'a corrupt primary file must not fall through to a healthy secondary')
})

test('removal clears both names', () => {
  const env = scratchHome()
  ensureModeAtMint({ localAgentId: 'local:abc', fleetId: 'fleet:abc', env })
  const removed = removeModeFiles({ localAgentId: 'local:abc', fleetId: 'fleet:abc', env })
  assert.equal(removed.length, 2)
  assert.equal(readMode('fleet:abc', { env }).fault, 'missing')
})

test('the welcome re-ensure gives every live enforced agent a file and skips unenforced harnesses', () => {
  const env = scratchHome()
  const out = ensureModesForLiveAgents([
    { fleetId: 'fleet:c1', harness: 'claude' },
    { fleetId: 'fleet:x1', harness: 'codex' },
    { fleetId: 'fleet:m1', harness: 'muse' },
    { fleetId: 'fleet:a1', harness: 'agy' },
    { fleetId: 'fleet:g1', harness: 'goose' },
  ], { env, resolveLocalAgentId: (fleetId) => `local:${fleetId.replace('fleet:', '')}` })
  assert.deepEqual(out.map(r => r.fleetId), ['fleet:c1', 'fleet:x1', 'fleet:m1', 'fleet:a1'], 'claude, codex, muse, and agy enforce modes; retired goose is skipped')
  assert.equal(readMode('fleet:c1', { env }).mode, 'write')
  assert.equal(readMode('fleet:x1', { env }).mode, 'write')
  assert.equal(readMode('fleet:m1', { env }).mode, 'write')
  assert.equal(readMode('fleet:a1', { env }).mode, 'write')
  assert.equal(readMode('fleet:g1', { env }).fault, 'missing')
})

test('the welcome re-ensure is idempotent and cannot promote an agent out of Talk', () => {
  const env = scratchHome()
  writeModeFile({ id: 'fleet:c1', mode: 'talk', setBy: 'skip', env })
  ensureModesForLiveAgents([{ fleetId: 'fleet:c1', harness: 'claude' }], { env, resolveLocalAgentId: () => 'local:c1' })
  assert.equal(readMode('fleet:c1', { env }).mode, 'talk', 'a restart must not hand an agent back its tools')
  // And it is the restart leg: a file that went missing comes back.
  fs.rmSync(modeFilePath('fleet:c1', env))
  fs.rmSync(modeFilePath('local:c1', env))
  ensureModesForLiveAgents([{ fleetId: 'fleet:c1', harness: 'claude' }], { env, resolveLocalAgentId: () => 'local:c1' })
  assert.equal(readMode('fleet:c1', { env }).mode, 'write', 'a missing file is restored to the mint default')
})

test('the server rows override what the local re-ensure left, which is what keeps the server authoritative', () => {
  const env = scratchHome()
  ensureModesForLiveAgents([{ fleetId: 'fleet:c1', harness: 'claude' }], { env, resolveLocalAgentId: () => 'local:c1' })
  assert.equal(readMode('fleet:c1', { env }).mode, 'write')
  rebuildModeFiles([{ fleetId: 'fleet:c1', mode: 'talk', revision: 4 }], { env })
  assert.equal(readMode('fleet:c1', { env }).mode, 'talk')
  assert.equal(readMode('fleet:c1', { env }).revision, 4)
})

test('the mode file is ensured in buildCommand, so every launch path gets one', () => {
  // There are seven buildCommand call sites (mint, fresh, respawn, refresh,
  // doctor, codex session, claude session). A woken agent needs a mode exactly
  // as much as a minted one, and an agent with no file is denied every call.
  // Putting the call at each site is how one of those silently loses it, so
  // this asserts the single-call-in-the-funnel shape rather than the behaviour
  // of any one path.
  const src = fs.readFileSync(new URL('../agent-launch/index.mjs', import.meta.url), 'utf8')
  const calls = [...src.matchAll(/ensureModeAtMint\(/g)]
  assert.equal(calls.length, 1, `expected exactly one ensureModeAtMint call in agent-launch/index.mjs, found ${calls.length}. More than one means a per-call-site sprinkle, which is how a launch path loses its mode file.`)
  const buildCommandStart = src.indexOf('async function buildCommand({')
  const nextFunction = src.indexOf('\n// Low-level executor for the daemon mint core', buildCommandStart)
  assert.ok(buildCommandStart >= 0 && nextFunction > buildCommandStart, 'could not locate buildCommand to check the call is inside it')
  assert.ok(
    calls[0].index > buildCommandStart && calls[0].index < nextFunction,
    'the ensureModeAtMint call is outside buildCommand, so launch paths that do not go through that caller get no mode file',
  )
})

test('the real claude launch command installs the mode hook on a catch-all PreToolUse matcher', () => {
  const cmd = buildCmd({
    fleetId: 'fleet:abc',
    localAgentId: 'local:abc',
    tmuxSession: 'fleet-probe',
    model: 'claude-opus-5',
    name: 'probe',
    api: 'http://localhost:5176',
    env: { ...process.env, HOME: process.env.HOME },
  })
  assert.match(cmd, /agent-mode-hook\.mjs/, 'the mode hook is absent from the launch command')
  // Pull the --settings payload back out of the command and assert its shape,
  // rather than asserting on a substring of the whole command line.
  const m = cmd.match(/--settings '(\{.*?\})' /)
  assert.ok(m, 'could not recover the --settings JSON from the launch command')
  const settings = JSON.parse(m[1].replace(/'\\''/g, "'"))
  const pre = settings.hooks.PreToolUse
  assert.ok(Array.isArray(pre) && pre.length >= 2, 'expected the mode hook alongside the status hook')
  const modeEntry = pre.find(e => e.hooks?.some(h => String(h.command).includes('agent-mode-hook.mjs')))
  assert.ok(modeEntry, 'no PreToolUse entry runs the mode hook')
  assert.equal(modeEntry.matcher, '', 'the mode matcher must be catch-all, or Talk leaks every unlisted tool')
  assert.equal(pre.indexOf(modeEntry), 0, 'the mode gate should run before the status hook')
  // The status hook must survive: this change adds a gate, it does not replace
  // the daemon's existing observation.
  assert.ok(pre.some(e => e.hooks?.some(h => String(h.command).includes('/api/fleet/agent-hook'))), 'the status hook was displaced')
})

// --- The identity-precedence defect ---
//
// The daemon re-ensure wrote a fleet-id file saying `write` for an agent whose
// local-id file said `talk`, the reader took the fleet id first, and the agent
// read /etc/hosts. The gate handed back tools that had been taken away.
//
// Two halves, and both are needed. The writer keeps every identity file equal;
// the reader refuses to guess when they are not. Neither alone is enough: a
// writer can still crash between two files, and a reader that picks a winner
// hides which file is stale.

test('two identity files that disagree deny, naming both paths and both modes', () => {
  const env = scratchHome()
  writeModeFile({ id: 'fleet:a', mode: 'write', setBy: 'daemon-ready', env })
  writeModeFile({ id: 'local:a', mode: 'talk', setBy: 'skip', env })
  const resolved = readModeForEnv({ env: { ...env, FLEET_ID: 'fleet:a', FLEET_LOCAL_ID: 'local:a' } })
  assert.equal(resolved.fault, 'identities-disagree', 'a disagreement must not resolve to either mode')
  assert.deepEqual(resolved.modes.sort(), ['talk', 'write'])
  // The message has to name both files, or whoever reads it cannot tell which
  // one is stale.
  assert.match(resolved.detail, /fleet%3Aa\.json says "write"/)
  assert.match(resolved.detail, /local%3Aa\.json says "talk"/)
})

test('the live case specifically: fleet says write, local says talk, and the agent is NOT given write', () => {
  const env = scratchHome()
  writeModeFile({ id: 'fleet:868ade79', mode: 'write', setBy: 'daemon-ready', env })
  writeModeFile({ id: 'd8e9dfb4', mode: 'talk', setBy: 'skip', env })
  const resolved = readModeForEnv({ env: { ...env, FLEET_ID: 'fleet:868ade79', FLEET_LOCAL_ID: 'd8e9dfb4' } })
  assert.notEqual(resolved.mode, 'write', 'this is the promotion that let a Talk agent read /etc/hosts')
  assert.equal(resolved.fault, 'identities-disagree')
})

test('agreeing identity files resolve normally, so the deny is about disagreement only', () => {
  const env = scratchHome()
  writeModeFile({ id: 'fleet:a', mode: 'look', setBy: 'skip', env })
  writeModeFile({ id: 'local:a', mode: 'look', setBy: 'skip', env })
  const resolved = readModeForEnv({ env: { ...env, FLEET_ID: 'fleet:a', FLEET_LOCAL_ID: 'local:a' } })
  assert.equal(resolved.fault, undefined)
  assert.equal(resolved.mode, 'look')
})

test('a Talk-to-Write change takes effect on an agent with two files', () => {
  // This is what most-restrictive-wins would have broken: an upgrade must
  // actually arrive, not be held back by whichever file is read.
  const env = scratchHome()
  setModeForAgent({ fleetId: 'fleet:a', localAgentId: 'local:a', mode: 'talk', setBy: 'skip', env })
  assert.equal(readModeForEnv({ env: { ...env, FLEET_ID: 'fleet:a', FLEET_LOCAL_ID: 'local:a' } }).mode, 'talk')
  setModeForAgent({ fleetId: 'fleet:a', localAgentId: 'local:a', mode: 'write', setBy: 'skip', env })
  const after = readModeForEnv({ env: { ...env, FLEET_ID: 'fleet:a', FLEET_LOCAL_ID: 'local:a' } })
  assert.equal(after.fault, undefined, 'the upgrade must not read as a disagreement')
  assert.equal(after.mode, 'write')
})

test('a mode change writes every identity file, so no partial set is left behind', () => {
  const env = scratchHome()
  const out = setModeForAgent({ fleetId: 'fleet:a', localAgentId: 'local:a', mode: 'look', env })
  assert.equal(out.written.length, 2)
  assert.equal(out.partial, false)
  assert.equal(readMode('fleet:a', { env }).mode, 'look')
  assert.equal(readMode('local:a', { env }).mode, 'look')
})

test('the re-ensure resolves the local id and writes a matching pair, not a fleet-only default', () => {
  const env = scratchHome()
  // The agent already has a local-id file on talk, which is the live case.
  writeModeFile({ id: 'local:a', mode: 'talk', setBy: 'skip', env })
  const out = ensureModesForLiveAgents(
    [{ fleetId: 'fleet:a', harness: 'claude' }],
    { env, resolveLocalAgentId: () => 'local:a' },
  )
  assert.equal(out[0].mode, 'talk', 'the existing local mode must win over the mint default')
  assert.equal(readMode('fleet:a', { env }).mode, 'talk', 'the fleet file must be written to match, not to write')
  const resolved = readModeForEnv({ env: { ...env, FLEET_ID: 'fleet:a', FLEET_LOCAL_ID: 'local:a' } })
  assert.equal(resolved.fault, undefined, 'the pair must agree after the re-ensure')
  assert.equal(resolved.mode, 'talk')
})

test('an agent whose local id will not resolve is skipped rather than given a fleet-only file', () => {
  const env = scratchHome()
  const out = ensureModesForLiveAgents(
    [{ fleetId: 'fleet:a', harness: 'claude' }],
    { env, resolveLocalAgentId: () => null },
  )
  assert.match(out[0].skipped, /refusing to write a fleet-only mode file/)
  assert.equal(readMode('fleet:a', { env }).fault, 'missing', 'a half-known agent must not get a half-written mode')
})
