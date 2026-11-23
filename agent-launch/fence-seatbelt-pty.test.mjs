import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildSeatbeltProfile } from '../bin/fence-seatbelt.mjs'
import { fenceSettings } from './fence.mjs'

// A fenced lane with no broad write root (math, wd, class, guidance) denied
// every write outside its roots, /dev/ptmx and /dev/ttysN included, so AGY's
// run_command failed with "failed to create PTY: operation not permitted"
// (2026-11-23, idio-partner). The terminal devices are re-allowed; the
// fleet.db deny must still hold.

const here = path.dirname(fileURLToPath(import.meta.url))
const seatbelt = path.join(here, '..', 'bin', 'fence-seatbelt.mjs')

function sandboxUsable() {
  try {
    const out = execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], { encoding: 'utf8', timeout: 10000 })
    return out.trim() === 'ok'
  } catch {
    return false
  }
}

test('a fence with no broad write root re-allows the terminal devices', () => {
  const profile = buildSeatbeltProfile({ filesystem: { allowWrite: ['/tmp/x'], denyRead: [], denyWrite: [] } })
  const allow = profile.split('\n').find(line => line.startsWith('(allow file-write*'))
  assert.ok(allow?.includes('(literal "/dev/ptmx")'), allow)
  assert.ok(allow.includes('(literal "/dev/tty")'), allow)
  assert.ok(allow.includes('(regex #"^/dev/ttys[0-9]+$")'), allow)
})

test('live: openpty works under a restricted fence, and fleet.db stays unwritable', {
  skip: process.platform !== 'darwin' || !sandboxUsable(),
}, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seatbelt-pty-')))
  const canary = path.join(os.homedir(), '.config', 'tlda', `fleet.db-pty-test-${process.pid}`)
  try {
    const settings = fenceSettings({ workspace: root, write_roots: [root], git: 'read' })
    const file = path.join(root, 'settings.json')
    fs.writeFileSync(file, JSON.stringify(settings))
    assert.ok(!buildSeatbeltProfile(settings).includes('(allow file-write* (subpath "/"))'))
    const run = (...argv) => execFileSync(process.execPath, [seatbelt, '--settings', file, '--', ...argv], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
    assert.match(run('/usr/bin/python3', '-c', 'import os,pty; m,s=pty.openpty(); print(os.ttyname(s))'), /^\/dev\/ttys\d+\n$/)
    assert.throws(() => run('/bin/sh', '-c', `: > '${canary}'`), 'a fleet.db* write must stay denied')
    assert.ok(!fs.existsSync(canary))
  } finally {
    fs.rmSync(canary, { force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
