import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'websocket-boundary-guard.mjs')

// Runs the real guard over a tree holding one unlisted file. The tree is not a
// git checkout, so the guard walks it.
function runGuardOn(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-guard-'))
  try {
    fs.mkdirSync(path.join(root, 'bin'))
    fs.copyFileSync(GUARD, path.join(root, 'bin', 'websocket-boundary-guard.mjs'))
    fs.mkdirSync(path.join(root, 'src'))
    fs.writeFileSync(path.join(root, 'src', 'probe.mjs'), source)
    return spawnSync(process.execPath, [path.join(root, 'bin', 'websocket-boundary-guard.mjs')], { encoding: 'utf8' })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('a socket after a regex literal containing a quote is still found', () => {
  const r = runGuardOn([
    "const host = raw.replace(/[\"']/g, '')",
    'const ws = new WebSocket(`wss://${host}/x`)',
    '',
  ].join('\n'))
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /src\/probe\.mjs: 1 WebSocket construction site\(s\) at line\(s\) 2/)
})

test('a socket after division on the same line is still found', () => {
  const r = runGuardOn([
    "const half = total / 2; const label = 'a/b'",
    'const ws = new WebSocket(url)',
    '',
  ].join('\n'))
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /src\/probe\.mjs: 1 WebSocket construction site\(s\) at line\(s\) 2/)
})

test('a socket written inside a regex literal is not counted', () => {
  const r = runGuardOn('const re = /new WebSocket\\(/\n')
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test('a socket built from a renamed ws import is found', () => {
  const r = runGuardOn("import WS from 'ws'\nconst s = new WS(url)\n")
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /src\/probe\.mjs: 1 WebSocket construction site\(s\) at line\(s\) 2/)
})
