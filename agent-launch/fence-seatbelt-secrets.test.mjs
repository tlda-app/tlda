import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pathPatternMatcher, buildSeatbeltProfile } from '../bin/fence-seatbelt.mjs'

// Secrets-refusal gate: the fence's **-prefixed deny patterns (FENCE_SECRET_PATTERNS
// in agent-launch/fence.mjs) must actually refuse .env/*.pem reads. Proved void on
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
  for (const pattern of ['**/.env', '**/*.pem', '**/*.key']) {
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
  const pemRe = new RegExp(regexOf('**/*.pem'))
  assert.ok(pemRe.test('/a/b/key.pem'), 'nested .pem must match')
  assert.ok(!pemRe.test('/a/b/key.pemx'), 'neighbour must not match')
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
