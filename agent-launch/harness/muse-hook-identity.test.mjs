import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { prepareFleetConfig } from './muse.mjs'

test('Muse PreToolUse and PostToolUse hooks carry inline FLEET_* identity env so sanitized /bin/sh subprocesses never hit Fault: no-identity', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-hook-env-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'source', 'muse')
  mkdirSync(source, { recursive: true })
  writeFileSync(path.join(source, 'auth.json'), '{"test":"ok"}')
  const laneDir = path.join(dir, 'lane-config')
  mkdirSync(path.join(laneDir, 'skills'), { recursive: true })
  writeFileSync(path.join(laneDir, 'AGENTS.md'), '# Lane guidance\n')

  const fleetId = 'fleet:muse-worker-42'
  const localAgentId = 'local:muse-mint-42'
  const modeFile = path.join(dir, '.config', 'tlda', 'agent-modes', `${encodeURIComponent(fleetId)}.json`)
  mkdirSync(path.dirname(modeFile), { recursive: true })
  writeFileSync(modeFile, JSON.stringify({ mode: 'write' }))

  const prepared = prepareFleetConfig({
    fleetId,
    localAgentId,
    name: 'muse-worker',
    tmuxSession: 'fleet-muse-worker',
    env: {
      XDG_CONFIG_HOME: path.dirname(source),
      TMPDIR: dir,
      TLDA_ENV: 'testing',
      TLDA_AGENT_CONFIG_DIR: laneDir,
      TLDA_MACHINE_ID: 'mini',
    },
  })
  const settings = JSON.parse(readFileSync(path.join(prepared.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8'))
  assert.equal(settings.hooks.PreToolUse.length, 2, 'expected mode hook + lane bridge hook')
  assert.equal(settings.hooks.PostToolUse.length, 1, 'expected lane PostToolUse hook')
  for (const hookGroup of [...settings.hooks.PreToolUse, ...settings.hooks.PostToolUse]) {
    const cmd = hookGroup.hooks[0].command
    assert.match(cmd, /FLEET_ID='fleet:muse-worker-42'/)
    assert.match(cmd, /FLEET_LOCAL_ID='local:muse-mint-42'/)
    assert.match(cmd, /FLEET_MINT_ID='local:muse-mint-42'/)
    assert.match(cmd, /FLEET_HARNESS='muse'/)
    assert.match(cmd, /TLDA_ENV='testing'/)
  }

  // Execute the generated PreToolUse command under a sanitized environment with ZERO FLEET_* vars:
  const sanitizedEnv = { PATH: process.env.PATH, HOME: dir }
  const modeHookCmd = settings.hooks.PreToolUse[0].hooks[0].command
  for (const toolName of ['mcp__tlda__login', 'mcp__tlda__inbox', 'Read']) {
    const rawOut = execFileSync('/bin/sh', ['-c', modeHookCmd], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} }),
      env: sanitizedEnv,
      encoding: 'utf8',
    })
    assert.doesNotMatch(rawOut, /no-identity/, `${toolName} must not fail with Fault: no-identity`)
    assert.deepEqual(JSON.parse(rawOut), {}, `${toolName} must pass mode gate with {}`)
  }
})
