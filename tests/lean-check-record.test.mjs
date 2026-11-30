import assert from 'node:assert/strict'
import test from 'node:test'
import { leanCheckStatus, parseLeanCheckRecord, leanCheckRecordPath, leanBlockDeclaration } from '../shared/lean-check-record.mjs'

const SHA = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const record = (endpoints, extra = {}) => ({
  version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: 'checks/main/claims.lean', sha256: SHA,
  revision: 'c'.repeat(40), checkedAt: '2026-11-26T00:00:00.000Z', ok: true, endpoints, ...extra,
})
const exact = { label: 'thm:exact', name: 'Claims.exact', statement: '∀ (n : Nat), n + 0 = n', axioms: ['propext', 'borrowed_lemma'], sorry: false }
const partial = { label: 'thm:partial', name: 'Claims.partial', statement: '∀ (n : Nat), 0 + n = n', axioms: ['sorryAx'], sorry: true }

test('a record parses, and malformed ones name what is wrong', () => {
  assert.ok(parseLeanCheckRecord(JSON.stringify(record([exact]))).record)
  assert.match(parseLeanCheckRecord('{').error, /not JSON/)
  assert.match(parseLeanCheckRecord(JSON.stringify({ ...record([]), version: 2 })).error, /version/)
  assert.match(parseLeanCheckRecord(JSON.stringify({ ...record([]), sha256: 'x' })).error, /sha256/)
  assert.match(parseLeanCheckRecord(JSON.stringify(record([{ label: 'thm:x' }]))).error, /no name/)
  assert.equal(leanCheckRecordPath('checks/a.lean'), 'checks/a.lean.lean-check.json')
})

test('no record, or no endpoint for the label, is not checked and still names the declaration', () => {
  const none = leanCheckStatus({ label: 'thm:exact', currentSha256: SHA, declaration: 'exact' })
  assert.equal(none.status, 'not-checked')
  assert.equal(none.name, 'exact')
  assert.equal(none.toolchain, null)
  const missing = leanCheckStatus({ record: record([partial]), label: 'thm:exact', currentSha256: SHA })
  assert.equal(missing.status, 'not-checked')
  assert.equal(missing.toolchain, 'leanprover/lean4:v4.36.0', 'the run that was made is still reported')
})

test('checked lists only nonstandard axioms as assumed', () => {
  const status = leanCheckStatus({ record: record([exact]), label: 'thm:exact', currentSha256: SHA, currentRevision: 'd'.repeat(40) })
  assert.equal(status.status, 'checked')
  assert.deepEqual(status.assumes, ['borrowed_lemma'])
  assert.equal(status.name, 'Claims.exact')
  assert.equal(status.statement, '∀ (n : Nat), n + 0 = n')
  assert.equal(status.checkedRevision, 'c'.repeat(40))
  assert.equal(status.currentRevision, 'd'.repeat(40))
})

test('an admitted gap is partial; removing it is checked', () => {
  assert.equal(leanCheckStatus({ record: record([partial]), label: 'thm:partial', currentSha256: SHA }).status, 'partial')
  assert.equal(leanCheckStatus({ record: record([partial]), label: 'thm:partial', currentSha256: SHA }).admitted, true)
  const proved = { ...partial, axioms: [], sorry: false }
  assert.equal(leanCheckStatus({ record: record([proved]), label: 'thm:partial', currentSha256: SHA }).status, 'checked')
})

test('a block covering a named part of the claim is partial and says which part', () => {
  const status = leanCheckStatus({ record: record([exact]), label: 'thm:exact', part: '(i)', currentSha256: SHA })
  assert.equal(status.status, 'partial')
  assert.equal(status.part, '(i)')
  assert.equal(status.admitted, false)
})

test('other companion bytes than the record checked are stale, whatever the record said', () => {
  const status = leanCheckStatus({ record: record([exact]), label: 'thm:exact', currentSha256: OTHER, currentRevision: 'e'.repeat(40) })
  assert.equal(status.status, 'stale')
  assert.equal(status.checkedSha256, SHA)
  assert.equal(status.currentSha256, OTHER)
  assert.equal(status.checkedRevision, 'c'.repeat(40))
  assert.equal(status.currentRevision, 'e'.repeat(40))
})

test('a failed run is check failed with its first error, never partial', () => {
  const failed = { label: 'thm:exact', name: 'Claims.exact', axioms: ['sorryAx'], sorry: true, error: 'claims.lean:12:4: error: type mismatch' }
  const status = leanCheckStatus({ record: record([failed], { ok: false }), label: 'thm:exact', currentSha256: SHA })
  assert.equal(status.status, 'check-failed')
  assert.equal(status.error, 'claims.lean:12:4: error: type mismatch')
  const runFailed = leanCheckStatus({ record: record([exact], { ok: false, error: 'claims.lean:3:0: error: unknown identifier' }), label: 'thm:exact', currentSha256: SHA })
  assert.equal(runFailed.status, 'check-failed')
  assert.match(runFailed.error, /unknown identifier/)
})

test('a block’s endpoint is the one theorem or lemma it declares, as the checker records; definitions are not endpoints', () => {
  const at = text => leanBlockDeclaration(text, { startLine: 1, endLine: text.split('\n').length })
  assert.equal(at('-- ---- \\ref{def:obj} ----\nnoncomputable def objective (x : Nat) : Nat := x\n'), null, 'a definition alone is read as source')
  assert.equal(at('-- ---- \\ref{def:obj} ----\nstructure Design where\n  n : Nat\n'), null, 'a structure alone is read as source')
  assert.equal(at('-- ---- \\ref{thm:x} ----\ndef helper : Nat := 1\ntheorem main_result : helper = 1 := rfl\n'), 'main_result', 'one theorem among helper definitions is the endpoint')
  assert.equal(at('-- ---- \\ref{lem:y} ----\nlemma bound : True := trivial\n'), 'bound')
  assert.equal(at('-- ---- \\ref{thm:z} ----\ntheorem a : True := trivial\ntheorem b : True := trivial\n'), null, 'two theorems name no single endpoint')
})
