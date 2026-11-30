// The slow-query log stops growing: past the cap it moves aside to .1 and a
// new file starts, so at most two generations are kept.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('a slow-query log past its cap moves to .1 and starts again', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tlda-slowquery-cap-'))
  const saved = { HOME: process.env.HOME, TLDA_SLOWQUERY_LOG_MAX_BYTES: process.env.TLDA_SLOWQUERY_LOG_MAX_BYTES }
  process.env.HOME = home
  process.env.TLDA_SLOWQUERY_LOG_MAX_BYTES = '4096'
  try {
    const dir = join(home, '.config', 'tlda')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'slowquery.log')
    // Already over the cap when this process starts, as on testing.
    writeFileSync(file, `${JSON.stringify({ old: 'x'.repeat(8000) })}\n`)
    const { appendSlowQueryLine } = await import('./slowquery-log.mjs')
    for (let i = 0; i < 250; i++) {
      appendSlowQueryLine({ kind: 'test', i, pad: 'y'.repeat(100) })
      await new Promise(resolve => setImmediate(resolve))
    }
    // Appends are asynchronous: wait for the last one rather than a fixed time.
    for (let tries = 0; tries < 200; tries++) {
      if (readFileSync(file, 'utf8').includes('"i":249')) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const rotated = readFileSync(`${file}.1`, 'utf8')
    assert.ok(rotated.includes('"old"') || rotated.includes('"kind":"test"'), 'the earlier lines moved to .1')
    assert.ok(statSync(file).size < 8000 + 250 * 140, `the live file restarted: ${statSync(file).size} bytes`)
    assert.ok(!readFileSync(file, 'utf8').includes('"old"'), 'the line that was over the cap is not in the live file')
    const last = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1)
    assert.equal(last.i, 249, 'the newest line is in the live file')
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    rmSync(home, { recursive: true, force: true })
  }
})
