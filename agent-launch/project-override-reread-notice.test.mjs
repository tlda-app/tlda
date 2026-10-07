// The rereadNotice key must survive both schema gates: a daemon.yaml carrying
// it still loads, and a project .tlda-daemon.yaml carrying it still mints —
// the 2026-07-25 failure mode was a start that died on an unknown key, and the
// 2026-09-19 repeat was mints dying on one. Each positive case has its negative
// control: an actually-unknown key must still throw.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DAEMON_CONFIG_TOP_LEVEL_KEYS,
  PROJECT_DAEMON_OVERRIDE_TOP_LEVEL_KEYS,
} from '../shared/daemon-config-schema.mjs'
import { readDaemonConfig, readDaemonConfigForCwd } from './permission-ledger.mjs'

const REREAD_BLOCK = [
  'rereadNotice:',
  '  text: "joined text"',
  '  surfaces: [chat, edit]',
  '  editExtensions: [qmd, md]',
  '',
].join('\n')

test('the key is allow-listed in both schemas', () => {
  assert.ok(DAEMON_CONFIG_TOP_LEVEL_KEYS.includes('rereadNotice'))
  assert.ok(PROJECT_DAEMON_OVERRIDE_TOP_LEVEL_KEYS.includes('rereadNotice'))
})

test('a daemon.yaml carrying the key loads with it intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reread-base-'))
  const file = join(dir, 'daemon.yaml')
  writeFileSync(file, `statusScanSeconds: 3\n${REREAD_BLOCK}`)
  const config = readDaemonConfig(file)
  assert.equal(config.rereadNotice.text, 'joined text')
  assert.deepEqual(config.rereadNotice.surfaces, ['chat', 'edit'])
})

test('a project override carrying the key joins without breaking the mint path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reread-project-'))
  const projectDir = join(dir, 'proj')
  mkdirSync(projectDir, { recursive: true })
  const baseFile = join(dir, 'daemon.yaml')
  writeFileSync(baseFile, 'statusScanSeconds: 3\n')
  writeFileSync(join(projectDir, '.tlda-daemon.yaml'), `${REREAD_BLOCK}`)
  const joined = readDaemonConfigForCwd(projectDir, baseFile)
  assert.equal(joined.rereadNotice.text, 'joined text')
})

test('negative controls: an actually-unknown key still throws on both paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reread-unknown-'))
  const projectDir = join(dir, 'proj')
  mkdirSync(projectDir, { recursive: true })
  const baseFile = join(dir, 'daemon.yaml')
  writeFileSync(baseFile, 'statusScanSeconds: 3\ndefinitelyNotAKey: 1\n')
  assert.throws(() => readDaemonConfig(baseFile), /unknown key\(s\): definitelyNotAKey/)
  writeFileSync(baseFile, 'statusScanSeconds: 3\n')
  writeFileSync(join(projectDir, '.tlda-daemon.yaml'), 'definitelyNotAKey: 1\n')
  assert.throws(() => readDaemonConfigForCwd(projectDir, baseFile), /unknown key\(s\): definitelyNotAKey/)
})
