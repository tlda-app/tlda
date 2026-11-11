// A long-lived service is kept across a deploy only when nothing it runs has
// changed. The fingerprint must change with each thing the voice bridge runs
// and stay put for everything else.
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { serviceFingerprint, importClosure } from './role-service-fingerprint.mjs'

const repo = join(import.meta.dirname, '../..')

function tree(t) {
  const dir = mkdtempSync(join(tmpdir(), 'role-fingerprint-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const path of ['bin/deepgram-runtime', 'shared', 'scripts/imac-role', 'config/examples']) mkdirSync(join(dir, path), { recursive: true })
  cpSync(join(repo, 'bin/deepgram-runtime'), join(dir, 'bin/deepgram-runtime'), { recursive: true })
  for (const file of importClosure(repo, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs').files) {
    cpSync(file, join(dir, file.slice(repo.length + 1)))
  }
  cpSync(join(repo, 'scripts/imac-role/role-start.sh'), join(dir, 'scripts/imac-role/role-start.sh'))
  cpSync(join(repo, 'config/examples/nats-server.conf'), join(dir, 'config/examples/nats-server.conf'))
  for (const [name, version] of [['@deepgram/sdk', '5.7.0'], ['ws', '8.21.1']]) {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true })
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
  }
  writeFileSync(join(dir, 'server.mjs'), '// the app server\n')
  return dir
}

const voice = dir => serviceFingerprint(dir, 'voice', {})
const broker = dir => serviceFingerprint(dir, 'broker', { natsVersion: 'nats-server: v2.11.0' })

test('an app-only change keeps voice and the broker', t => {
  const dir = tree(t)
  const [v, b] = [voice(dir), broker(dir)]
  writeFileSync(join(dir, 'server.mjs'), '// the app server, changed\n')
  assert.equal(voice(dir), v)
  assert.equal(broker(dir), b)
})

test('the bridge, a file it imports, a package it loads or its launch line restarts voice', t => {
  const dir = tree(t)
  const before = voice(dir)
  for (const change of [
    () => writeFileSync(join(dir, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs'), readFileSync(join(dir, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs'), 'utf8') + '\n// changed\n'),
    () => writeFileSync(join(dir, 'shared/voice-audio-clock.mjs'), readFileSync(join(dir, 'shared/voice-audio-clock.mjs'), 'utf8') + '\n// changed\n'),
    () => writeFileSync(join(dir, 'node_modules/ws/package.json'), JSON.stringify({ name: 'ws', version: '8.22.0' })),
    () => writeFileSync(join(dir, 'scripts/imac-role/role-start.sh'), readFileSync(join(dir, 'scripts/imac-role/role-start.sh'), 'utf8').replace('--port 8180 --host 127.0.0.1', '--port 8180 --host 127.0.0.1 --verbose')),
  ]) {
    const prior = voice(dir)
    change()
    assert.notEqual(voice(dir), prior)
  }
  assert.notEqual(voice(dir), before)
})

test('a changed broker template restarts the broker and leaves voice', t => {
  const dir = tree(t)
  const [v, b] = [voice(dir), broker(dir)]
  writeFileSync(join(dir, 'config/examples/nats-server.conf'), readFileSync(join(dir, 'config/examples/nats-server.conf'), 'utf8') + '\n# changed\n')
  assert.notEqual(broker(dir), b)
  assert.equal(voice(dir), v)
})
