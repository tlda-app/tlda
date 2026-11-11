import assert from 'node:assert/strict'
import test from 'node:test'
import { startMemorySampler } from './memory-sampler.mjs'

test('server memory logs once a minute, reports current measurements, and stops on cleanup', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const lines = []
  let usage = { rss: 100, heapUsed: 50 }
  const now = new Date('2026-01-01T00:00:00.000Z')
  const stop = startMemorySampler({ log: { log: line => lines.push(line) }, memoryUsage: () => usage, now: () => now })
  t.after(stop)
  t.mock.timers.tick(59_999)
  assert.deepEqual(lines, [])
  t.mock.timers.tick(1)
  const sample = JSON.parse(lines[0].slice('[server-memory] '.length))
  assert.deepEqual(sample, { at: now.toISOString(), pid: process.pid, rss: 100, heapUsed: 50, unit: 'bytes' })
  usage = { rss: 200, heapUsed: 150 }
  t.mock.timers.tick(60_000)
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[1].slice('[server-memory] '.length)).heapUsed, 150)
  stop()
  t.mock.timers.tick(120_000)
  assert.equal(lines.length, 2)
})
