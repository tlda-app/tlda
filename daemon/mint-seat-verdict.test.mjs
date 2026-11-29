// The seat a mint lands on is the one its policy reads: the harness its model
// launches on, and for Claude the account the mint bills.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mintSeatOf, mintSeatVerdictFrom } from './mint-seat-verdict.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const win = usedPercent => [{ name: 'weekly', usedPercent, resetsAtMs: NOW + 86_400_000 }]
const held = [
  { harness: 'codex', account: null, status: 'exhausted', windows: win(100) },
  { harness: 'claude', account: null, status: 'ok', windows: win(20) },
  { harness: 'claude', account: 'team', status: 'exhausted', windows: win(100) },
  { harness: 'claude', account: 'max', status: 'ok', windows: win(95) },
  { harness: 'agy', account: null, status: 'unknown', reason: 'no agy login found where a launch reads it' },
]
const plan = (harness, alias, mintClaudeCenter) => ({ modelSpec: { harness, alias }, mintClaudeCenter })

test('a codex mint reads the codex seat: exhausted refuses, force mints with a warning', () => {
  assert.match(mintSeatVerdictFrom(plan('codex', 'gpt-6'), held, { now: NOW }).verdict.refuse, /^gpt-6's seat is exhausted/)
  assert.match(mintSeatVerdictFrom(plan('codex', 'gpt-6'), held, { force: true, now: NOW }).verdict.warn, /Minted anyway \(force\)/)
})

test('a Claude mint reads the account it bills, not the login in place', () => {
  assert.equal(mintSeatVerdictFrom(plan('claude', 'opus'), held, { now: NOW }).verdict, null, 'login in place: 80% left')
  assert.match(mintSeatVerdictFrom(plan('claude', 'opus', 'team'), held, { now: NOW }).verdict.refuse, /^opus's \(claude account team\) seat is exhausted/)
  assert.match(mintSeatVerdictFrom(plan('claude', 'opus', 'max'), held, { now: NOW }).verdict.warn, /seat is low \(5% left/)
})

test('unknown, unread, and bot mints are never refused', () => {
  assert.equal(mintSeatVerdictFrom(plan('agy', 'gemini'), held, { now: NOW }).verdict, null)
  assert.equal(mintSeatVerdictFrom(plan('codex', 'gpt-6'), null, { now: NOW }).verdict, null, 'no reading held yet')
  assert.equal(mintSeatOf({ explicitKind: 'bot', modelSpec: { harness: 'bot' } }), null)
})
