// On the real filesystem: the sandbox token is written 0600 inside the sandbox
// root, over an existing file's mode, and never through a symlink.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'

import { preflightSandboxRoot, sandboxDaemonEnv, writeFileReplacing, writeSandboxDaemonToken } from './sandbox-daemon-token.mjs'

function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'sandbox-token-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'state')
  const configDir = join(root, 'daemon-cfg')
  mkdirSync(configDir, { recursive: true })
  return { base, root, configDir }
}

const mode = path => statSync(path).mode & 0o777

test('a fresh token file is written 0600 with the token, and no temp file is left', t => {
  const { root, configDir } = sandbox(t)
  const target = writeSandboxDaemonToken({ root, configDir, token: 'rw-1' })
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { tokenRw: 'rw-1' })
  assert.equal(mode(target), 0o600)
  assert.deepEqual(readdirSync(configDir), ['tokens.json'])
})

test('an existing 0644 tokens.json is replaced and ends 0600', t => {
  const { root, configDir } = sandbox(t)
  const target = join(configDir, 'tokens.json')
  writeFileSync(target, JSON.stringify({ tokenRw: 'old' }), { mode: 0o644 })
  chmodSync(target, 0o644)
  writeSandboxDaemonToken({ root, configDir, token: 'rw-2' })
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { tokenRw: 'rw-2' })
  assert.equal(mode(target), 0o600)
})

test('a symlinked tokens.json is refused and its target is untouched', t => {
  const { base, root, configDir } = sandbox(t)
  const elsewhere = join(base, 'real-tokens.json')
  writeFileSync(elsewhere, 'keep me')
  symlinkSync(elsewhere, join(configDir, 'tokens.json'))
  assert.throws(() => writeSandboxDaemonToken({ root, configDir, token: 'rw-3' }), /is a symlink/)
  assert.equal(readFileSync(elsewhere, 'utf8'), 'keep me')
})

test('a symlinked config dir is refused, and nothing is written where it points', t => {
  const { base, root } = sandbox(t)
  const elsewhere = join(base, 'elsewhere')
  mkdirSync(elsewhere)
  const linked = join(root, 'linked-cfg')
  symlinkSync(elsewhere, linked)
  assert.throws(() => writeSandboxDaemonToken({ root, configDir: linked, token: 'rw-4' }), /is a symlink/)
  assert.deepEqual(readdirSync(elsewhere), [])
})

test('a config dir reached through a symlinked parent is refused', t => {
  const { base, root } = sandbox(t)
  const elsewhere = join(base, 'elsewhere')
  mkdirSync(join(elsewhere, 'daemon-cfg'), { recursive: true })
  symlinkSync(elsewhere, join(root, 'via'))
  assert.throws(() => writeSandboxDaemonToken({ root, configDir: join(root, 'via', 'daemon-cfg'), token: 'rw-5' }), /outside the sandbox root|through a symlink/)
  assert.deepEqual(readdirSync(join(elsewhere, 'daemon-cfg')), [])
})

test('a config dir outside the sandbox root is refused', t => {
  const { base, root } = sandbox(t)
  const outside = join(base, 'outside-cfg')
  mkdirSync(outside)
  assert.throws(() => writeSandboxDaemonToken({ root, configDir: outside, token: 'rw-6' }), /outside the sandbox root/)
  assert.deepEqual(readdirSync(outside), [])
})

// What token a process started with this environment resolves, through the
// daemon's own resolver (shared/config.mjs getRwToken, read at import).
function resolvedToken(env) {
  const config = pathToFileURL(join(import.meta.dirname, '..', '..', 'shared', 'config.mjs')).href
  return execFileSync(process.execPath, ['--input-type=module', '-e', `const { getRwToken } = await import(${JSON.stringify(config)}); process.stdout.write(String(getRwToken()))`], { env, encoding: 'utf8' })
}

test('a sandbox daemon started from a shell holding a token resolves the sandbox token, not the inherited one', t => {
  const { root, configDir } = sandbox(t)
  writeSandboxDaemonToken({ root, configDir, token: 'sandbox-rw-sentinel' })
  const shell = { ...process.env, TLDA_TOKEN: 'inherited-live-sentinel', TLDA_TOKEN_RW: 'inherited-rw-sentinel', TLDA_BROKER_PASSWORD: 'inherited-broker-sentinel' }
  // Positive control: the plain inherited environment resolves the inherited token.
  assert.equal(resolvedToken({ ...shell, TLDA_CONFIG_DIR: configDir }), 'inherited-live-sentinel')
  const env = sandboxDaemonEnv(shell, { TLDA_CONFIG_DIR: configDir })
  assert.equal(resolvedToken(env), 'sandbox-rw-sentinel')
  for (const name of ['TLDA_TOKEN', 'TLDA_TOKEN_RW', 'TLDA_BROKER_PASSWORD']) assert.equal(name in env, false, name)
})

function freshBase(t) {
  const base = mkdtempSync(join(tmpdir(), 'sandbox-token-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return base
}

test('the preflight passes a real sandbox root not yet created, and one that exists', t => {
  const base = freshBase(t)
  const root = join(base, 'state')
  assert.doesNotThrow(() => preflightSandboxRoot({ root, configDirs: [join(root, 'config'), join(root, 'daemon-cfg')] }))
  mkdirSync(join(root, 'daemon-cfg'), { recursive: true })
  assert.doesNotThrow(() => preflightSandboxRoot({ root, configDirs: [join(root, 'config'), join(root, 'daemon-cfg')] }))
})

test('a symlinked sandbox root is refused before anything is written where it points', t => {
  const base = freshBase(t)
  const elsewhere = join(base, 'elsewhere')
  mkdirSync(elsewhere)
  const root = join(base, 'state')
  symlinkSync(elsewhere, root)
  assert.throws(() => preflightSandboxRoot({ root, configDirs: [join(root, 'daemon-cfg')] }), /the sandbox state root .* is a symlink/)
  assert.deepEqual(readdirSync(elsewhere), [])
})

test('a symlinked ancestor of the sandbox root is refused', t => {
  const base = freshBase(t)
  mkdirSync(join(base, 'real'))
  symlinkSync(join(base, 'real'), join(base, 'link'))
  assert.throws(() => preflightSandboxRoot({ root: join(base, 'link', 'state') }), /an ancestor of the sandbox state root .* is a symlink/)
})

test('a symlinked config dir under the root is refused', t => {
  const base = freshBase(t)
  const root = join(base, 'state')
  mkdirSync(root)
  mkdirSync(join(base, 'elsewhere'))
  symlinkSync(join(base, 'elsewhere'), join(root, 'daemon-cfg'))
  assert.throws(() => preflightSandboxRoot({ root, configDirs: [join(root, 'daemon-cfg')] }), /under the sandbox state root, is a symlink/)
})

test("a sandbox root owned by another user is refused", t => {
  const base = freshBase(t)
  const root = join(base, 'state')
  mkdirSync(root)
  const owner = statSync(root).uid
  assert.throws(() => preflightSandboxRoot({ root, uid: owner + 1 }), new RegExp(`owned by uid ${owner}, not this user`))
})

for (const name of ['server.yaml', 'daemon.yaml']) {
  test(`a symlink at ${name} is refused by the preflight, and the writer will not follow it`, t => {
    const base = freshBase(t)
    const root = join(base, 'state')
    const configDir = join(root, 'config')
    mkdirSync(configDir, { recursive: true })
    const sentinel = join(base, `sentinel-${name}`)
    writeFileSync(sentinel, 'sentinel content')
    const target = join(configDir, name)
    symlinkSync(sentinel, target)
    assert.throws(() => preflightSandboxRoot({ root, configDirs: [configDir], files: [target] }), new RegExp(`${name.replace('.', '\\.')} is a symlink`))
    assert.throws(() => writeFileReplacing(target, 'overwritten', 0o644), /is a symlink; it is not written over/)
    assert.equal(readFileSync(sentinel, 'utf8'), 'sentinel content')
  })
}

test('the replacing writer writes at the given mode over a wider existing file, leaving no temp file', t => {
  const base = freshBase(t)
  const target = join(base, 'server.yaml')
  writeFileSync(target, 'old: 1\n')
  chmodSync(target, 0o666)
  writeFileReplacing(target, 'new: 2\n', 0o644)
  assert.equal(readFileSync(target, 'utf8'), 'new: 2\n')
  assert.equal(mode(target), 0o644)
  assert.deepEqual(readdirSync(base), ['server.yaml'])
})
