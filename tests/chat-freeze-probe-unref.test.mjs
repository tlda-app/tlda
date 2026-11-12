import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const probePath = fileURLToPath(new URL('../src/fleet/chat-freeze-probe.mjs', import.meta.url))
const equivPath = fileURLToPath(new URL('../src/fleet/filter-equivalence.mjs', import.meta.url))

test('startFreezeCensus and filter-equivalence unref their interval timers so JSDOM test processes exit promptly', () => {
  const startedAt = Date.now()
  const res = spawnSync(
    process.execPath,
    [
      '-e',
      [
        `const { startFreezeCensus } = await import(${JSON.stringify(probePath)});`,
        'globalThis.window = { location: { search: "" } };',
        'globalThis.localStorage = { getItem: () => null };',
        'startFreezeCensus(() => 0);',
        `await import(${JSON.stringify(equivPath)});`,
      ].join(' '),
    ],
    { timeout: 2000, encoding: 'utf8' },
  )
  const elapsedMs = Date.now() - startedAt
  assert.equal(res.error, undefined, `expected process to exit before timeout, got ${res.error?.code}`)
  assert.equal(res.status, 0, res.stderr)
  assert.ok(elapsedMs < 2000, `expected process to exit in <2000ms, took ${elapsedMs}ms`)
})
