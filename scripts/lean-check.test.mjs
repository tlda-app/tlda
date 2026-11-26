// The producer's pure parts. Lean's `--json` messages here are in the shape
// Lean 4 prints them (severity, pos {line, column}, data); the real-run
// evidence for the synthetic paper is recorded separately.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { checkRecord, companionEndpoints, probeLines, toolchainName } from './lean-check.mjs'
import { leanCheckStatus } from '../shared/lean-check-record.mjs'

const companion = [
  'axiom borrowed_lemma (n : Nat) : n + 0 = n', // 1
  'namespace Claims',                             // 2
  '-- ---- \\ref{thm:exact} ----',                // 3
  '-- > Adding zero preserves the value.',        // 4
  'theorem exact (n : Nat) : n + 0 = n := borrowed_lemma n', // 5
  '',                                              // 6
  '-- ---- \\ref{thm:partial} ----',              // 7
  '-- > Zero added on the left preserves the value.', // 8
  '-- theorem not_this : True := trivial',         // 9
  'theorem partial_claim (n : Nat) : 0 + n = n := by sorry', // 10
  '',                                              // 11
  '-- ---- \\ref{thm:none} ----',                 // 12
  'def helper := 1',                               // 13
  'end Claims',                                    // 14
  '',
].join('\n')

test('each block\'s single theorem is its endpoint, qualified by its namespace; comments do not count', () => {
  const endpoints = companionEndpoints(companion)
  assert.deepEqual(endpoints.map(e => [e.label, e.name]), [['thm:exact', 'Claims.exact'], ['thm:partial', 'Claims.partial_claim']])
})

const info = (line, data) => ({ severity: 'information', pos: { line, column: 0 }, data })
const err = (line, column, data) => ({ severity: 'error', pos: { line, column }, data })

function run(messages, content = companion) {
  const endpoints = companionEndpoints(content)
  const probe = probeLines(endpoints, 14)
  const at = (label, kind) => probe.find(p => endpoints[p.index].label === label && p.kind === kind).line
  return { at, record: m => checkRecord({ content, file: 'checks/main/claims.lean', endpoints, messages: m(at), toolchain: 'leanprover/lean4:v4.36.0', revision: 'c'.repeat(40), checkedAt: 'T' }) }
}

test('Lean\'s printed type is the statement, and #print axioms the axioms', () => {
  const { record } = run()
  const result = record(at => [
    { severity: 'warning', pos: { line: 10, column: 8 }, data: "declaration uses 'sorry'" },
    info(at('thm:exact', 'statement'), 'Claims.exact : ∀ (n : Nat), n + 0 = n'),
    info(at('thm:exact', 'axioms'), "'Claims.exact' depends on axioms: [borrowed_lemma]"),
    info(at('thm:partial', 'statement'), 'Claims.partial_claim : ∀ (n : Nat), 0 + n = n'),
    info(at('thm:partial', 'axioms'), "'Claims.partial_claim' depends on axioms: [sorryAx]"),
  ])
  assert.equal(result.ok, true)
  assert.equal(result.sha256, createHash('sha256').update(companion).digest('hex'))
  const [exact, partial] = result.endpoints
  assert.deepEqual(exact, { label: 'thm:exact', name: 'Claims.exact', statement: '∀ (n : Nat), n + 0 = n', axioms: ['borrowed_lemma'], sorry: false })
  assert.equal(partial.sorry, true)
  const status = label => leanCheckStatus({ record: result, label, currentSha256: result.sha256 }).status
  assert.equal(status('thm:exact'), 'checked')
  assert.equal(status('thm:partial'), 'partial')
})

test('an error inside a block fails that endpoint and the run, with its first line and position', () => {
  const { record } = run()
  const result = record(at => [
    err(5, 40, 'type mismatch\n  borrowed_lemma n\nhas type ...'),
    err(at('thm:exact', 'statement'), 0, "unknown constant 'Claims.exact'"),
    info(at('thm:partial', 'statement'), 'Claims.partial_claim : ∀ (n : Nat), 0 + n = n'),
    info(at('thm:partial', 'axioms'), "'Claims.partial_claim' depends on axioms: [sorryAx]"),
  ])
  assert.equal(result.ok, false)
  assert.equal(result.error, 'checks/main/claims.lean:5:40: error: type mismatch')
  assert.equal(result.endpoints[0].error, 'checks/main/claims.lean:5:40: error: type mismatch')
  assert.equal(result.endpoints[0].statement, undefined)
  assert.equal(leanCheckStatus({ record: result, label: 'thm:exact', currentSha256: result.sha256 }).status, 'check-failed')
  assert.equal(leanCheckStatus({ record: result, label: 'thm:partial', currentSha256: result.sha256 }).status, 'check-failed', 'a failed run is never partial')
})

test('a proof with no axioms says so', () => {
  const { record } = run()
  const result = record(at => [
    info(at('thm:exact', 'statement'), 'Claims.exact : ∀ (n : Nat), n + 0 = n'),
    info(at('thm:exact', 'axioms'), "'Claims.exact' does not depend on any axioms"),
    info(at('thm:partial', 'statement'), 'Claims.partial_claim : ∀ (n : Nat), 0 + n = n'),
    info(at('thm:partial', 'axioms'), "'Claims.partial_claim' does not depend on any axioms"),
  ])
  assert.deepEqual(result.endpoints[1].axioms, [])
  assert.equal(leanCheckStatus({ record: result, label: 'thm:partial', currentSha256: result.sha256 }).status, 'checked')
})

test('the toolchain is named from lean --version', () => {
  assert.equal(toolchainName('Lean (version 4.36.0, x86_64-unknown-linux-gnu, commit abc, Release)'), 'leanprover/lean4:v4.36.0')
  assert.throws(() => toolchainName('nothing'), /no version/)
})

// #print axioms replies, in the two forms Lean prints (src/Lean/Elab/Print.lean
// at lean4 v4.36.0). A missing or unrecognised reply is never zero axioms.
function exactOnly(axiomsMessage) {
  const content = 'axiom borrowed_lemma (n : Nat) : n + 0 = n\n-- ---- \\ref{thm:exact} ----\ntheorem exact (n : Nat) : n + 0 = n := borrowed_lemma n\n'
  const endpoints = companionEndpoints(content)
  const [statement, axioms] = probeLines(endpoints, 3)
  const messages = [info(statement.line, 'exact : ∀ (n : Nat), n + 0 = n'), ...(axiomsMessage ? [axiomsMessage(axioms.line)] : [])]
  const result = checkRecord({ content, file: 'claims.lean', endpoints, messages, toolchain: 'leanprover/lean4:v4.36.0', checkedAt: 'T' })
  return { result, status: leanCheckStatus({ record: result, label: 'thm:exact', currentSha256: result.sha256 }) }
}

test('a zero-axiom reply is checked with nothing assumed', () => {
  const { status } = exactOnly(line => info(line, "'exact' does not depend on any axioms"))
  assert.equal(status.status, 'checked')
  assert.deepEqual(status.assumes, [])
})

test('a reply listing borrowed_lemma is checked, assuming borrowed_lemma', () => {
  const { status } = exactOnly(line => info(line, "'exact' depends on axioms: [borrowed_lemma, propext]"))
  assert.equal(status.status, 'checked')
  assert.deepEqual(status.assumes, ['borrowed_lemma'])
})

test('a missing, unmatched or unrecognised axioms reply is check failed with the reason', () => {
  const missing = exactOnly(null)
  assert.equal(missing.status.status, 'check-failed')
  assert.match(missing.status.error, /exact: no #print axioms reply/)
  const other = exactOnly(line => info(line, "'other' does not depend on any axioms"))
  assert.equal(other.status.status, 'check-failed')
  assert.match(other.status.error, /unrecognised #print axioms reply/)
  const garbled = exactOnly(line => info(line, "'exact' depends on axioms"))
  assert.equal(garbled.status.status, 'check-failed')
})
