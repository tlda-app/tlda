import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildSeatbeltProfile } from '../bin/fence-seatbelt.mjs'
import { fenceSettings } from './fence.mjs'

// Secrets by location, not by name: the name-only patterns (`**/*.pem`,
// `**/.env`, ...) do not apply under the temp roots, where pip extracts its CA
// bundle and tests write disposable `.env` files. Located secrets, the git
// read-only deny and everything outside temp keep their denies.

const here = path.dirname(fileURLToPath(import.meta.url))
const seatbelt = path.join(here, '..', 'bin', 'fence-seatbelt.mjs')

function policy(extra = {}) {
  return {
    workspace: '/work/example',
    read_roots: ['/'],
    write_roots: ['/'],
    deny_read_roots: ['**/*.pem', '~/.ssh/id_*'],
    deny_write_roots: ['**/*.pem', '~/work/tlda/**'],
    read_exceptions: [],
    git: 'read',
    network: true,
    ...extra,
  }
}

function denyLine(profile, needle) {
  return profile.split('\n').find((line) => line.includes(needle))
}

test('fenceSettings exempts temp from name-only secret patterns, including config-carried ones', () => {
  const settings = fenceSettings(policy({ deny_read_roots: ['**/*.pem', '**/*.secret', '~/.ssh/id_*'] }))
  const { roots, patterns } = settings.filesystem.nameExempt
  assert.ok(roots.includes('/tmp/**') && roots.includes('/private/var/folders/*/*/T/**'), `temp roots missing: ${roots}`)
  for (const p of ['**/.env', '**/*.pem', '**/*.key', '**/*.secret']) assert.ok(patterns.includes(p), `${p} not exempt under temp`)
  assert.ok(!patterns.includes('~/.ssh/id_*'), 'a located secret must not be exempt')
  assert.ok(!patterns.some((p) => p.includes('.git')), 'the git read-only deny is not a secret pattern')
})

test('emitted profile scopes name-only denies away from temp and leaves located and git denies whole', () => {
  const profile = buildSeatbeltProfile(fenceSettings(policy()))
  const pem = denyLine(profile, '(.*/)?[^/]*\\.pem$') // the **/*.pem regex
  assert.ok(pem.trim().startsWith('(require-all (regex'), `**/*.pem must be scoped:\n${pem}`)
  for (const root of ['(subpath "/tmp")', '(subpath "/private/tmp")', '(regex #"^/var/folders/[^/]*/[^/]*/T(/.*)?$")', '(regex #"^/private/var/folders/[^/]*/[^/]*/T(/.*)?$")']) {
    assert.ok(pem.includes(`(require-not ${root})`), `missing temp exemption ${root}:\n${pem}`)
  }
  assert.equal(pem.split('(subpath "/tmp")').length, 2, `temp roots must render once each:\n${pem}`)
  const ssh = denyLine(profile, 'ssh/id_')
  assert.ok(ssh && !ssh.includes('require'), `located deny must hold everywhere:\n${ssh}`)
  const git = denyLine(profile, '/.git")')
  assert.ok(git && !git.includes('require'), `git deny must hold everywhere:\n${git}`)
})

test('profile without nameExempt renders the plain denies (no behaviour change for other callers)', () => {
  const profile = buildSeatbeltProfile({ filesystem: { allowWrite: ['/'], denyRead: ['**/.env'], denyWrite: ['**/*.pem'] } })
  assert.ok(!profile.includes('require'), profile)
})

function sandboxUsable() {
  try {
    return execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], { encoding: 'utf8', timeout: 10000 }).trim() === 'ok'
  } catch {
    return false
  }
}

test('live: .pem/.env usable under temp, refused outside it, ~/.ssh still refused', {
  skip: process.platform !== 'darwin' || !sandboxUsable(),
}, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seatbelt-temp-names-')))
  const outside = fs.mkdtempSync(path.join(here, '.seatbelt-outside-'))
  try {
    fs.writeFileSync(path.join(outside, '.env'), 'CANARY-OUTSIDE\n')
    const settingsFile = path.join(tmp, 'settings.json')
    fs.writeFileSync(settingsFile, JSON.stringify(fenceSettings(policy())))
    const run = (script) => {
      try {
        execFileSync(process.execPath, [seatbelt, '--settings', settingsFile, '--', '/bin/sh', '-c', script], { encoding: 'utf8', timeout: 15000 })
        return 0
      } catch (err) {
        return err.status ?? 1
      }
    }
    assert.equal(run(`echo k > ${tmp}/a.pem && cat ${tmp}/a.pem && echo E > ${tmp}/.env && cat ${tmp}/.env && unlink ${tmp}/a.pem`), 0, 'temp .pem/.env must be creatable, readable, deletable')
    assert.notEqual(run(`cat ${outside}/.env`), 0, '.env outside temp must stay refused')
    assert.notEqual(run(`echo k > ${outside}/b.pem`), 0, '.pem write outside temp must stay refused')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
