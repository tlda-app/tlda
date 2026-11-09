import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { applyReaderTransition, configHash, prepareReaderTransition } from '../scripts/fly-reader-config.mjs'
import { installFlyConfig } from '../scripts/install-fly-config.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'reader-config-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), installed = join(root, 'installed')
  mkdirSync(join(source, 'course'), { recursive: true }); mkdirSync(installed)
  const oldServer = Buffer.from('tokenGating: true\nclassroomReaderUrls: ["https://preview.operator.local/"]\n# keep this comment\n')
  const server = Buffer.from(oldServer.toString().replace('["https://preview.operator.local/"]', '["https://preview.operator.local/", "https://course.operator.local/"]'))
  const daemon = Buffer.from('environments:\n  default: course\n  values:\n    course:\n      database: https://backend.operator.local\n      store: https://backend.operator.local\n      licenseKey: ""\n')
  const expectedServer = configHash(oldServer), expectedDaemon = configHash(daemon)
  for (const [file, bytes] of [['server.yaml', oldServer], ['daemon.yaml', daemon]]) writeFileSync(join(installed, file), bytes)
  writeFileSync(join(installed, 'fleet.db'), 'existing application data')
  writeFileSync(join(source, 'course', 'server.yaml'), server)
  writeFileSync(join(source, 'course', 'daemon.yaml'), daemon)
  const transition = prepareReaderTransition({ deployment: 'course', oldServer, daemon, server, expectedServer, expectedDaemon })
  return { root, source, installed, oldServer, server, daemon, transition, instances: [{ deployment: 'course', installed }] }
}

test('explicit exact-pair transition passes the real installer; ordinary adoption still refuses it', t => {
  const p = setup(t)
  assert.throws(() => installFlyConfig(p.source, p.instances), /source\/installed drift/)
  installFlyConfig(p.source, p.instances, { readerTransition: p.transition, dryRun: true })
  assert.deepEqual(readFileSync(join(p.installed, 'server.yaml')), p.oldServer)
  installFlyConfig(p.source, p.instances, { readerTransition: p.transition })
  assert.deepEqual(readFileSync(join(p.installed, 'server.yaml')), p.server)
  assert.deepEqual(readFileSync(join(p.installed, 'daemon.yaml')), p.daemon)
  assert.equal(readFileSync(join(p.installed, 'fleet.db'), 'utf8'), 'existing application data')
  assert.equal(applyReaderTransition(p.installed, p.transition).changed, false)
})

test('both installed hashes are fixed; unrelated source or installed drift cannot borrow the transition', t => {
  const p = setup(t)
  for (const [file, bytes] of [['server.yaml', Buffer.from(p.oldServer.toString() + '# concurrent edit\n')], ['daemon.yaml', Buffer.from(p.daemon.toString() + '# concurrent edit\n')]]) {
    const path = join(p.installed, file), before = readFileSync(path)
    writeFileSync(path, bytes)
    assert.throws(() => installFlyConfig(p.source, p.instances, { readerTransition: p.transition }), /pinned|outside/)
    assert.deepEqual(readFileSync(path), bytes)
    writeFileSync(path, before)
  }
  writeFileSync(join(p.source, 'course/daemon.yaml'), p.daemon.toString() + '# unreviewed source\n')
  assert.throws(() => installFlyConfig(p.source, p.instances, { readerTransition: p.transition }), /declared daemon/)
  assert.deepEqual(readFileSync(join(p.installed, 'server.yaml')), p.oldServer)
  assert.throws(() => prepareReaderTransition({ deployment: 'course', oldServer: p.oldServer, server: Buffer.from(p.server.toString().replace('true', 'false')), daemon: p.daemon,
    expectedServer: p.transition.expectedServer, expectedDaemon: p.transition.expectedDaemon }), /Only the reviewed/)
})

test('rollback restores old bytes before the unchanged old-image adoption command runs', t => {
  const p = setup(t)
  installFlyConfig(p.source, p.instances, { readerTransition: p.transition })
  const restored = applyReaderTransition(p.installed, p.transition, { reverse: true })
  assert.equal(restored.serverHash, p.transition.expectedServer)
  assert.deepEqual(readFileSync(join(p.installed, 'server.yaml')), p.oldServer)
  writeFileSync(join(p.source, 'course/server.yaml'), p.oldServer)
  // The exact existing boot CLI has no transition option in this step.
  const result = spawnSync(process.execPath, [new URL('../scripts/install-fly-config.mjs', import.meta.url).pathname,
    p.source, 'course', p.installed], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(applyReaderTransition(p.installed, p.transition, { reverse: true }).changed, false)
  writeFileSync(join(p.installed, 'daemon.yaml'), p.daemon.toString() + '# other work\n')
  assert.throws(() => applyReaderTransition(p.installed, p.transition, { reverse: true }), /pinned/)
})

test('actual interrupted staging leaves the old complete installed pair intact', t => {
  const p = setup(t)
  const huge = Buffer.from(p.server.toString().replace('["https://preview.operator.local/", "https://course.operator.local/"]',
    JSON.stringify(Array.from({ length: 400 }, (_, i) => `https://reader-${i}.operator.local/`))))
  const transition = prepareReaderTransition({ deployment: 'course', oldServer: p.oldServer, daemon: p.daemon, server: huge,
    expectedServer: p.transition.expectedServer, expectedDaemon: p.transition.expectedDaemon })
  writeFileSync(join(p.source, 'course/server.yaml'), huge)
  const file = join(p.root, 'transition.json'); writeFileSync(file, JSON.stringify(transition))
  const result = spawnSync('/bin/sh', ['-c', 'ulimit -f 2; exec "$@"', 'limited-config', process.execPath,
    new URL('../scripts/install-fly-config.mjs', import.meta.url).pathname,
    p.source, 'course', p.installed, '--reader-transition', file], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /EFBIG|file too large/i)
  assert.deepEqual(readFileSync(join(p.installed, 'server.yaml')), p.oldServer)
  assert.deepEqual(readFileSync(join(p.installed, 'daemon.yaml')), p.daemon)
})

test('a reviewed transition may remove the voice-box keys and nothing else', t => {
  const root = mkdtempSync(join(tmpdir(), 'reader-config-voice-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), installed = join(root, 'installed')
  mkdirSync(join(source, 'pic'), { recursive: true }); mkdirSync(installed)
  const oldServer = Buffer.from([
    'tokenGating: true',
    '# How this server reaches the bridge.',
    'deepgramBridgeUrl: ws://voice.operator.internal:8180',
    '',
    '# How the browser reaches it.',
    'deepgramDirectUrl: wss://voice.operator.local',
    'classroomReaderUrls: ["https://preview.operator.local/"]',
    '',
  ].join('\n'))
  const removed = Buffer.from(oldServer.toString()
    .replace('deepgramBridgeUrl: ws://voice.operator.internal:8180\n', '')
    .replace('deepgramDirectUrl: wss://voice.operator.local\n', ''))
  const daemon = Buffer.from('environments:\n  default: pic\n  values:\n    pic:\n      database: https://backend.operator.local\n      store: https://backend.operator.local\n      licenseKey: ""\n')
  const expectedServer = configHash(oldServer), expectedDaemon = configHash(daemon)
  for (const [file, bytes] of [['server.yaml', oldServer], ['daemon.yaml', daemon]]) writeFileSync(join(installed, file), bytes)
  writeFileSync(join(source, 'pic', 'server.yaml'), removed)
  writeFileSync(join(source, 'pic', 'daemon.yaml'), daemon)
  const prepare = server => prepareReaderTransition({ deployment: 'pic', oldServer, daemon, server: Buffer.from(server), expectedServer, expectedDaemon })

  const transition = prepare(removed)
  assert.deepEqual(transition.removedKeys, ['deepgramBridgeUrl', 'deepgramDirectUrl'])
  const instances = [{ deployment: 'pic', installed }]
  assert.throws(() => installFlyConfig(source, instances), /source\/installed drift/)
  installFlyConfig(source, instances, { readerTransition: transition })
  assert.deepEqual(readFileSync(join(installed, 'server.yaml')), removed)

  // Removing the keys does not license any other difference.
  assert.throws(() => prepare(removed.toString().replace('tokenGating: true', 'tokenGating: false')), /Only the reviewed/)
  assert.throws(() => prepare(removed.toString().replace('# How the browser reaches it.\n', '')), /Only the reviewed/)
  assert.throws(() => prepare(oldServer.toString().replace('ws://voice.operator.internal:8180', 'ws://elsewhere.operator.internal:8180')), /no value change|Only the reviewed/)
  assert.throws(() => prepare(oldServer.toString() + 'appName: Other\n'), /no value change|Only the reviewed/)
})
