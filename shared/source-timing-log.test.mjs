import assert from 'node:assert/strict'
import test from 'node:test'
import { createSourceTimingLog } from './source-timing-log.mjs'

test('a throwing diagnostic logger is contained and later emission reports its failure count', () => {
  let throwing = true
  const rows = []
  const record = createSourceTimingLog({ info(line) { if (throwing) throw new Error('log unavailable'); rows.push(line) } })
  assert.doesNotThrow(() => record('source-startup-recovery', { phase: 'start' }))
  assert.doesNotThrow(() => record('source-startup-recovery', { phase: 'end' }))
  throwing = false
  record('source-startup-recovery', { phase: 'start' })
  assert.equal(JSON.parse(rows[0].slice('[source-startup-recovery] '.length)).loggingFailures, 2)
})
