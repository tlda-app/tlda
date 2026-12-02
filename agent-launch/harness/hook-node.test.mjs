import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { agentModeHookCommand, hookNodePath, laneHookBridgeCommand } from './lane-hooks.mjs'

// Homebrew's Node is built without the startup snapshot: on the Mini each hook
// paid ~330 ms of CPU to start (2026-12-02), and the mode hook runs on every
// tool call. Hooks run on the nodejs.org build in ~/.local/node-hooks when the
// machine has it, and on the daemon's Node when it does not.
test('hooks run on the installed hooks Node, and on the daemon Node without it', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-hook-node-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  assert.equal(hookNodePath(home, '/daemon/node'), '/daemon/node', 'nothing installed')
  const installed = path.join(home, '.local', 'node-hooks', 'bin', 'node')
  fs.mkdirSync(path.dirname(installed), { recursive: true })
  fs.writeFileSync(installed, '#!/bin/sh\n', { mode: 0o644 })
  assert.equal(hookNodePath(home, '/daemon/node'), '/daemon/node', 'present but not executable')
  fs.chmodSync(installed, 0o755)
  assert.equal(hookNodePath(home, '/daemon/node'), installed)
})

test('the mode hook and the lane bridge default to the hooks Node', () => {
  const node = hookNodePath()
  assert.ok(agentModeHookCommand().startsWith(`'${node}' `))
  assert.ok(laneHookBridgeCommand({ event: 'PreToolUse', harness: 'codex' }).startsWith(`'${node}' `))
})
