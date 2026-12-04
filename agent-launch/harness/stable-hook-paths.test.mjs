import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { stableRuntimePath } from '../stable-runtime-path.mjs'
import { agentModeHookPath, laneHookBridgePath } from './lane-hooks.mjs'

// tuesday-fixer, 2026-12-02: every tool call failed in its PreToolUse hook with
// "Cannot find module …/testing-releases/f63cebbe5…/bin/agent-mode-hook.mjs" —
// release GC had deleted the release its launch config named. A hook baked
// into a launch names the file through the stable runtime root instead.
function deployTree(t) {
  const deploy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deploy-')))
  t.after(() => fs.rmSync(deploy, { recursive: true, force: true }))
  const release = path.join(deploy, 'testing-releases', 'abc123')
  fs.mkdirSync(path.join(release, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(release, 'bin', 'agent-mode-hook.mjs'), '')
  const current = path.join(deploy, 'testing-current')
  fs.symlinkSync(release, current)
  return { release, current }
}

test('a hook in the running release is named through the runtime root, so it survives release GC', t => {
  const { release, current } = deployTree(t)
  const runtime = { runtimeRoot: current, declared: true }
  const hook = path.join(release, 'bin', 'agent-mode-hook.mjs')
  assert.equal(stableRuntimePath(hook, { runtime, releaseRoot: release }), path.join(current, 'bin', 'agent-mode-hook.mjs'))
  // The point: once the release directory is gone, the baked path still resolves
  // through the runtime root to the release that is current then.
  const next = path.join(path.dirname(release), 'def456')
  fs.mkdirSync(path.join(next, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(next, 'bin', 'agent-mode-hook.mjs'), '')
  fs.rmSync(current)
  fs.symlinkSync(next, current)
  fs.rmSync(release, { recursive: true, force: true })
  assert.ok(fs.existsSync(stableRuntimePath(path.join(next, 'bin', 'agent-mode-hook.mjs'), { runtime, releaseRoot: next })))
  assert.ok(fs.existsSync(path.join(current, 'bin', 'agent-mode-hook.mjs')), 'the path baked for the old release still resolves')
})

test('a checkout that is not the declared runtime keeps its own paths', t => {
  const { release, current } = deployTree(t)
  const checkout = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-checkout-')))
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }))
  const own = path.join(checkout, 'bin', 'agent-mode-hook.mjs')
  assert.equal(stableRuntimePath(own, { runtime: { runtimeRoot: current, declared: true }, releaseRoot: checkout }), own)
  assert.equal(stableRuntimePath(path.join(release, 'bin', 'x'), { runtime: { runtimeRoot: current, declared: false }, releaseRoot: release }), path.join(release, 'bin', 'x'))
})

test('the mode hook and the lane bridge are named through the runtime root when this process runs from it', t => {
  const repo = fs.realpathSync(path.resolve(import.meta.dirname, '../..'))
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-runtime-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const current = path.join(dir, 'testing-current')
  fs.symlinkSync(repo, current)
  const options = { runtime: { runtimeRoot: current, declared: true }, releaseRoot: repo }
  assert.equal(agentModeHookPath(options), path.join(current, 'bin', 'agent-mode-hook.mjs'))
  const bridge = laneHookBridgePath(options)
  assert.equal(bridge, path.join(current, 'bin', 'lane-hook-bridge.mjs'))
  const response = execFileSync(process.execPath, [bridge, 'PostInvocation', 'agy'], {
    input: JSON.stringify({ conversationId: path.basename(dir) }),
    encoding: 'utf8',
  })
  assert.deepEqual(JSON.parse(response), {}, 'even an empty invocation returns a hook response')
})
