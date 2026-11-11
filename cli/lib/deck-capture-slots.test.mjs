import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitForCaptureSlot } from './deck-capture.mjs'

test('two captures run, a third waits its turn and is told its place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-slots-'))
  try {
    const a = await waitForCaptureSlot({ dir, slots: 2, pollMs: 20 })
    const b = await waitForCaptureSlot({ dir, slots: 2, pollMs: 20 })
    const heard = []
    let third = null
    const waiting = waitForCaptureSlot({ dir, slots: 2, pollMs: 20, onQueue: p => heard.push(p) }).then(s => { third = s })
    await new Promise(r => setTimeout(r, 150))
    assert.equal(third, null, 'the third capture must not start while two run')
    assert.deepEqual(heard, [1])
    await a.release()
    await waiting
    assert.ok(third.waitedMs >= 100)
    await b.release()
    await third.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a ticket left by a dead process does not hold the line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-slots-'))
  try {
    mkdirSync(join(dir, 'queue'), { recursive: true })
    writeFileSync(join(dir, 'queue', `${String(1).padStart(15, '0')}-999999`), '')
    const s = await waitForCaptureSlot({ dir, slots: 1, pollMs: 20 })
    assert.equal(readdirSync(join(dir, 'queue')).length, 0)
    await s.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the slot queue lives where every agent fence lets the runner write', async () => {
  const { captureSlotDir } = await import('./deck-capture.mjs')
  const { fenceSettings } = await import('../../agent-launch/fence.mjs')
  const { pathPatternMatcher } = await import('../../bin/fence-seatbelt.mjs')
  const policy = { workspace: '/opt/example/workspace', read_roots: [], write_roots: [], git: 'read' }
  for (const env of [{}, { TLDA_CONFIG_DIR: '/opt/example/config' }]) {
    const roots = fenceSettings(policy, { env }).filesystem.allowWrite
    const probe = join(captureSlotDir(env), 'queue', 'ticket')
    const writable = roots.some(root => {
      const m = pathPatternMatcher(root)
      const re = m.match(/^\(regex #"(.*)"\)$/)
      return re ? new RegExp(re[1]).test(probe) : (m.startsWith('(subpath') && probe.startsWith(m.match(/"(.*)"/)[1]))
    })
    assert.ok(writable, `${probe} is outside the fence's write roots`)
  }
})
