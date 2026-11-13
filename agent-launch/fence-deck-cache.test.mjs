import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { fenceSettings } from './fence.mjs'
import { buildSeatbeltProfile, pathPatternMatcher } from '../bin/fence-seatbelt.mjs'

const policy = { workspace: '/opt/example/workspace', read_roots: [], write_roots: [], git: 'read' }

test('a scoped grant permits reader cache writes without granting the config directory', () => {
  const config = path.join(os.homedir(), '.config', 'tlda')
  const settings = fenceSettings(policy, { env: {} })
  const roots = settings.filesystem.allowWrite
  assert.ok(roots.includes(path.join(config, 'deck-capture-artifacts')))
  // rehearse/attend keep their state under the reader's config dir too.
  assert.ok(roots.includes(path.join(config, 'deck-rehearsals')))
  assert.ok(roots.includes(path.join(config, 'deck-rehearsals', '**')))
  assert.ok(!roots.includes(config))
  assert.ok(!roots.includes(path.join(config, '**')))
  for (const prefix of ['deck-capture', 'document-view']) {
    const pointer = path.join(config, `${prefix}.*.json`)
    assert.ok(roots.includes(pointer))
    const regex = new RegExp(pathPatternMatcher(pointer).match(/^\(regex #"(.*)"\)$/)[1])
    assert.ok(regex.test(path.join(config, `${prefix}.testing.json`)))
    assert.ok(!regex.test(path.join(config, 'tokens.json')))
    assert.ok(!regex.test(path.join(config, `${prefix}.testing.json.bak`)))
  }
  assert.ok(buildSeatbeltProfile(settings).includes('(deny file-write* (subpath "/"))'))
})

test('the cache follows the effective config override rather than the harness config', () => {
  for (const value of ['/opt/example/config', 'relative-config']) {
    const config = path.resolve(policy.workspace, value)
    const roots = fenceSettings(policy, { env: { TLDA_CONFIG_DIR: value, CODEX_HOME: '/opt/example/codex' } }).filesystem.allowWrite
    assert.ok(roots.includes(path.join(config, 'deck-capture-artifacts')))
    assert.ok(roots.includes(path.join(config, 'deck-capture.*.json')))
    assert.ok(roots.includes(path.join(config, 'document-view.*.json')))
    assert.ok(!roots.includes(path.join(os.homedir(), '.config', 'tlda', 'deck-capture-artifacts')))
    assert.ok(!roots.includes(config))
  }
})

test('explicit denies remain after cache allowances and empty grants gain no cache roots', () => {
  const config = '/opt/example/config'
  const artifact = path.join(config, 'deck-capture-artifacts')
  const denied = `${artifact}/private/**`
  const pointerDenied = path.join(config, 'document-view.testing.json')
  const chapterArtifacts = path.join(config, 'document-view-artifacts')
  const settings = fenceSettings({ ...policy, write_roots: [chapterArtifacts, `${chapterArtifacts}/**`], deny_write_roots: [denied, pointerDenied] }, { env: { TLDA_CONFIG_DIR: config } })
  assert.ok(settings.filesystem.allowWrite.includes(chapterArtifacts))
  assert.ok(settings.filesystem.denyWrite.includes(denied))
  const profile = buildSeatbeltProfile(settings)
  assert.ok(profile.indexOf('(deny file-write*\n') > profile.indexOf(`(subpath "${artifact}")`))
  assert.ok(profile.includes(pathPatternMatcher(denied)))
  assert.ok(profile.indexOf(`(literal "${pointerDenied}")`) > profile.indexOf(pathPatternMatcher(path.join(config, 'document-view.*.json'))))
  const empty = fenceSettings({ ...policy, empty: true }, { env: { TLDA_CONFIG_DIR: config } })
  assert.equal(empty.filesystem.defaultDenyRead, true)
  assert.ok(!empty.filesystem.allowWrite.some(root => /deck-capture|document-view|deck-rehearsals/.test(root)))
  assert.ok(buildSeatbeltProfile(empty).includes('(deny file-write* (subpath "/"))'))
})
