import assert from 'node:assert/strict'
import test from 'node:test'

import { usageLimitPeriod, usageLimitReset } from '../src/fleet/usage-limit-text.ts'

const at = (iso: string) => Date.parse(iso)

test('a reset clock in a named zone is the first such time after the refusal', () => {
  // Skip's screenshot, 2026-12-01: observed 2:55 AM EST.
  assert.deepEqual(usageLimitReset("You've hit your 5-hour limit · resets 5:10am (America/New_York)", '2026-12-01T07:55:00Z'),
    { kind: 'time', atMs: at('2026-12-01T10:10:00Z') })
  // Observed in the evening: the reset is the next morning.
  assert.deepEqual(usageLimitReset("You've hit your 5-hour limit · resets 5:10am (America/New_York)", '2026-12-01T23:00:00Z'),
    { kind: 'time', atMs: at('2026-12-02T10:10:00Z') })
  // Across the spring-forward change: 5am EDT.
  assert.deepEqual(usageLimitReset("You've hit your session limit · resets 5am (America/New_York)", '2026-03-08T06:30:00Z'),
    { kind: 'time', atMs: at('2026-03-08T09:00:00Z') })
  assert.deepEqual(usageLimitReset("You've hit your session limit · resets 10pm (America/New_York)", '2026-11-24T05:01:00Z'),
    { kind: 'time', atMs: at('2026-11-25T03:00:00Z') })
})

test('a reset in any other form is kept as written, and an absent one is absent', () => {
  assert.deepEqual(usageLimitReset("You've hit your 5-hour limit · resets 11am", '2026-11-24T05:01:00Z'), { kind: 'stated', text: '11am' })
  assert.deepEqual(usageLimitReset("You've hit your weekly limit · resets Dec 3, 5pm (America/New_York)", '2026-12-01T07:55:00Z'),
    { kind: 'stated', text: 'Dec 3, 5pm (America/New_York)' })
  assert.deepEqual(usageLimitReset("You've hit your 5-hour limit · resets 5am (Nowhere/Zone)", '2026-12-01T07:55:00Z'),
    { kind: 'stated', text: '5am (Nowhere/Zone)' })
  assert.equal(usageLimitReset("You've hit your weekly limit", '2026-12-01T07:55:00Z'), null)
  assert.equal(usageLimitReset(undefined, '2026-12-01T07:55:00Z'), null)
})

test('the limit period is read from the refusal', () => {
  assert.equal(usageLimitPeriod("You've hit your 5-hour limit · resets 5:10am (America/New_York)"), '5-hour')
  assert.equal(usageLimitPeriod("You've hit your weekly limit"), 'weekly')
  assert.equal(usageLimitPeriod("You've hit your usage limit"), null)
})
