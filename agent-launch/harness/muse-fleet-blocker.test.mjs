import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertMuseFleetReady, buildCmd, capabilities } from './muse.mjs'

test('buildCmd throws a non-empty error message when fleetReady is false even if fleetBlocker is null', () => {
  assert.throws(
    () => buildCmd({
      fleetId: 'fleet:12345678',
      model: 'muse-spark',
      cwd: '/tmp',
      _capabilities: { ...capabilities, fleetReady: false, fleetBlocker: null },
    }),
    /^Error: Muse fleet launch is not yet verified$/
  )

  assert.throws(
    () => assertMuseFleetReady(
      { localAgentId: 'fleet:12345678' },
      { ...capabilities, fleetReady: false, fleetBlocker: 'Custom fleet gate reason' },
    ),
    /^Error: Custom fleet gate reason$/
  )
})

test('capabilities.fleetReady is enabled on main and buildCmd accepts fleet identities when auth is present', t => {
  assert.equal(capabilities.fleetReady, true)
  const dir = mkdtempSync(join(tmpdir(), 'muse-fleet-ready-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configHome = join(dir, 'config')
  mkdirSync(join(configHome, 'muse'), { recursive: true })
  writeFileSync(join(configHome, 'muse/auth.json'), '{"ok":true}\n', { mode: 0o600 })

  const fleetId = `fleet:${randomBytes(4).toString('hex')}`
  t.after(() => rmSync(join(tmpdir(), 'tlda-muse-launch', encodeURIComponent(fleetId)), { recursive: true, force: true }))
  const cmd = buildCmd({
    fleetId,
    model: 'muse-spark',
    cwd: dir,
    harnessOptions: {
      env: { XDG_CONFIG_HOME: configHome },
    },
  })
  assert.equal(typeof cmd, 'string')
  assert.match(cmd, /muse/)
})
