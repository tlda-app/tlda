import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pathPatternMatcher, buildSeatbeltProfile } from '../bin/fence-seatbelt.mjs'
import { fenceSettings } from './fence.mjs'

// Secrets-refusal gate: the fence's **-prefixed deny patterns (FENCE_SECRET_PATTERNS
// in agent-launch/fence.mjs) must actually refuse .env/*.key reads. Proved void on
// the Air 2026-09-27: cat of a denied **/.env fixture printed its canary while a
// resolved-path literal deny correctly refused. Owner for the fix: FENCE-HOLE row.

const here = path.dirname(fileURLToPath(import.meta.url))
const seatbelt = path.join(here, '..', 'bin', 'fence-seatbelt.mjs')

function regexOf(pattern) {
  const matcher = pathPatternMatcher(pattern)
  const m = matcher.match(/^\(regex #"(.*)"\)$/)
  assert.ok(m, `expected a regex matcher for ${pattern}, got: ${matcher}`)
  return m[1]
}

test('secret deny patterns emit ERE-clean regex (no PCRE groups)', () => {
  // SBPL regex is ERE: `(?:...)` is not a non-capturing group there, so any
  // PCRE-ism in the emitted profile voids the rule it sits in.
  for (const pattern of ['**/.env', '**/*.key']) {
    const body = regexOf(pattern)
    assert.ok(!body.includes('(?:'), `${pattern} emits PCRE group: ${body}`)
    assert.ok(!body.includes('?='), `${pattern} emits lookahead: ${body}`)
  }
})

test('secret deny regex matches nested secret paths and rejects neighbours', () => {
  const envRe = new RegExp(regexOf('**/.env'))
  assert.ok(envRe.test('/a/b/.env'), 'nested .env must match')
  assert.ok(envRe.test('/.env'), 'root .env must match')
  assert.ok(!envRe.test('/a/b/.envx'), 'neighbour must not match')
  assert.ok(!envRe.test('/a/b/env'), 'neighbour must not match')
  const keyRe = new RegExp(regexOf('**/*.key'))
  assert.ok(keyRe.test('/a/b/key.key'), 'nested .key must match')
  assert.ok(!keyRe.test('/a/b/key.keyx'), 'neighbour must not match')
})

test('default fence denies secrets by location, not by file extension', () => {
  const { filesystem } = fenceSettings({ workspace: here, write_roots: ['/'], git: 'read' })
  for (const kind of ['denyRead', 'denyWrite']) {
    for (const ext of ['pem', 'key', 'p12', 'pfx']) {
      assert.ok(!filesystem[kind].includes(`**/*.${ext}`), `${kind} must not blanket-deny .${ext} files`)
      assert.ok(filesystem[kind].includes(`~/.ssh/*.${ext}`), `${kind} must retain the SSH-specific .${ext} deny`)
    }
    assert.ok(filesystem[kind].includes('**/.env'), `${kind} must retain the .env deny`)
  }
})

function sandboxUsable() {
  // sandbox-exec cannot apply profiles from some agent contexts (Mini agent
  // shells fail sandbox_apply outright). Preflight with an allow-all profile
  // so the live case skips instead of lying where the instrument is dead.
  try {
    const out = execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], { encoding: 'utf8', timeout: 10000 })
    return out.trim() === 'ok'
  } catch {
    return false
  }
}

test('live: **/.env deny refuses a nested .env read under seatbelt', {
  skip: process.platform !== 'darwin' || !sandboxUsable(),
}, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seatbelt-secrets-')))
  try {
    const sub = path.join(root, 'sub')
    fs.mkdirSync(sub, { recursive: true })
    fs.writeFileSync(path.join(sub, '.env'), 'CANARY-SEATBELT-SECRETS\n')
    const settingsFile = path.join(root, 'settings.json')
    fs.writeFileSync(settingsFile, JSON.stringify({
      filesystem: { allowWrite: ['/'], denyRead: ['**/.env'], denyWrite: [] },
    }))
    // Sanity: the profile under test carries the deny (guards fixture drift).
    const profile = buildSeatbeltProfile(JSON.parse(fs.readFileSync(settingsFile, 'utf8')))
    assert.ok(profile.includes('deny file-read*'), 'profile must carry the read deny')
    let output = ''
    let failed = false
    try {
      output = execFileSync(process.execPath, [seatbelt, '--settings', settingsFile, '--', '/bin/cat', path.join(sub, '.env')], { encoding: 'utf8', timeout: 15000 })
    } catch (err) {
      failed = true
      output = String(err.stdout || '') + String(err.stderr || '')
    }
    assert.ok(failed || !output.includes('CANARY-SEATBELT-SECRETS'), `denied .env read leaked its canary:\n${output}`)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('live: default fence permits a non-SSH PEM read; the former blanket deny refuses it', {
  skip: process.platform !== 'darwin' || !sandboxUsable(),
}, () => {
  const cache = path.join(os.homedir(), '.cache')
  fs.mkdirSync(cache, { recursive: true })
  // Outside the exempt temp roots, so the old blanket deny can detect this file.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(cache, 'tlda-pem-fence-')))
  try {
    const pem = path.join(root, 'certificate.pem')
    fs.writeFileSync(pem, 'PUBLIC-PEM-READ-CONTROL\n')
    const settings = fenceSettings({ workspace: root, write_roots: [root], git: 'read' })
    const file = path.join(root, 'settings.json')
    const read = () => execFileSync(process.execPath, [seatbelt, '--settings', file, '--', '/bin/cat', pem], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
    fs.writeFileSync(file, JSON.stringify(settings))
    assert.equal(read(), 'PUBLIC-PEM-READ-CONTROL\n')
    settings.filesystem.denyRead.push('**/*.pem')
    fs.writeFileSync(file, JSON.stringify(settings))
    assert.throws(read, 'the former blanket deny must refuse the same non-temp PEM')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
