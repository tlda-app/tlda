// An author's `-- uses: \ref{<project>:<label>} <Declaration>` line is a
// mapping, never evidence: it travels from the companion to the record and
// the claim's interface as the author's statement, carries no checked
// revision, and never changes the endpoint's status or its axioms.
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseSymbolicBlocks } from '../shared/symbolic-reading.mjs'
import { leanCheckStatus, parseLeanCheckRecord } from '../shared/lean-check-record.mjs'
import { checkRecord, companionEndpoints } from '../scripts/lean-check.mjs'
import { leanInterfacePage } from '../src/classroom/paperLeanSource.tsx'

const companion = [
  'namespace Downstream',
  'axiom upstream_base : ∀ n : Nat, n ≤ 2 * n',
  '-- ---- \\ref{thm:uses} ----',
  '-- > Every natural number is at most its double, by the upstream bound.',
  '-- uses: \\ref{xp-upstream:thm:base} Upstream.base',
  'theorem uses (n : Nat) : n ≤ 2 * n := upstream_base n',
  'end Downstream', '',
].join('\n')
const mapping = { project: 'xp-upstream', label: 'thm:base', declaration: 'Upstream.base' }

test('the parser reads a uses line as the block\'s mapping, and nothing else', () => {
  const [block] = parseSymbolicBlocks(companion)
  assert.deepEqual(block.uses, [mapping])
  const odd = parseSymbolicBlocks('-- ---- \\ref{a} ----\n-- uses: \\ref{bad project:x} Y\n-- uses: \\ref{nolabel} Y\ntheorem a : True := trivial\n')
  assert.deepEqual(odd[0].uses, [], 'a malformed uses line is not guessed at')
})

test('the producer writes the mapping beside, not into, what Lean reported', () => {
  const endpoints = companionEndpoints(companion)
  const lines = companion.split('\n').length - 1
  const record = checkRecord({ content: companion, file: 'checks/main/claims.lean', endpoints, toolchain: 'leanprover/lean4:v4.36.0',
    messages: [
      { severity: 'information', pos: { line: lines + 1 }, data: 'Downstream.uses : ∀ (n : Nat), n ≤ 2 * n' },
      { severity: 'information', pos: { line: lines + 2 }, data: "'Downstream.uses' depends on axioms: [Downstream.upstream_base]" },
    ] })
  const [endpoint] = record.endpoints
  assert.deepEqual(endpoint.axioms, ['Downstream.upstream_base'], 'the restated axiom stays in the axioms layer')
  assert.deepEqual(endpoint.mappings, [mapping])
  assert.ok(!('revision' in endpoint.mappings[0]), 'a mapping carries no revision')
  assert.deepEqual(parseLeanCheckRecord(JSON.stringify(record)).record.endpoints[0].mappings, [mapping])
  assert.match(parseLeanCheckRecord(JSON.stringify({ ...record, endpoints: [{ ...endpoint, mappings: [{ project: 'a b', label: 'x' }] }] })).error, /malformed mappings/)
})

test('a uses line the record would refuse is ignored, and the file\'s checks still read as checked', () => {
  // A whitespace-only label: if the producer wrote it, the record validator
  // would refuse the whole record and every claim in the file would read as
  // not checked.
  const bad = companion.replace('-- uses: \\ref{xp-upstream:thm:base} Upstream.base', '$&\n-- uses: \\ref{xp-upstream: } Upstream.other')
  assert.notEqual(bad, companion)
  const lines = bad.split('\n').length - 1
  const record = checkRecord({ content: bad, file: 'checks/main/claims.lean', endpoints: companionEndpoints(bad), toolchain: 'leanprover/lean4:v4.36.0',
    messages: [
      { severity: 'information', pos: { line: lines + 1 }, data: 'Downstream.uses : ∀ (n : Nat), n ≤ 2 * n' },
      { severity: 'information', pos: { line: lines + 2 }, data: "'Downstream.uses' depends on axioms: [Downstream.upstream_base]" },
    ] })
  const parsed = parseLeanCheckRecord(JSON.stringify(record))
  const status = leanCheckStatus({ record: parsed.record, label: 'thm:uses', currentSha256: record.sha256, uses: parseSymbolicBlocks(bad)[0].uses })
  assert.equal(status.status, 'checked', `record refused: ${parsed.error}`)
  assert.deepEqual(status.mappings, [mapping], 'the well-formed mapping beside it is kept')
})

test('the status carries the mapping whatever the evidence says, and the mapping changes no status', () => {
  const [block] = parseSymbolicBlocks(companion)
  const unchecked = leanCheckStatus({ label: 'thm:uses', currentSha256: 'a'.repeat(64), declaration: 'Downstream.uses', uses: block.uses })
  assert.equal(unchecked.status, 'not-checked')
  assert.deepEqual(unchecked.mappings, [mapping])
  const record = { version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: 'checks/main/claims.lean', sha256: 'a'.repeat(64), ok: true,
    endpoints: [{ label: 'thm:uses', name: 'Downstream.uses', statement: '∀ (n : Nat), n ≤ 2 * n', axioms: ['Downstream.upstream_base'], sorry: false }] }
  const withUses = leanCheckStatus({ record, label: 'thm:uses', currentSha256: 'a'.repeat(64), uses: block.uses })
  const without = leanCheckStatus({ record, label: 'thm:uses', currentSha256: 'a'.repeat(64) })
  assert.equal(withUses.status, 'checked')
  assert.deepEqual({ ...withUses, mappings: [] }, without, 'only the mapping differs')
  assert.deepEqual(withUses.assumes, ['Downstream.upstream_base'])
})

test('the interface shows the mapping as the author\'s, with no checked revision', () => {
  const check = leanCheckStatus({ label: 'thm:uses', currentSha256: 'a'.repeat(64), declaration: 'Downstream.uses', uses: [mapping] })
  const { html } = leanInterfacePage({ check, name: 'Theorem 1', label: 'thm:uses', revision: 'b'.repeat(40) })
  const doc = html.replace(/\s+/g, ' ')
  assert.match(doc, /<dt>Uses<\/dt><dd><code>xp-upstream:thm:base<\/code> via <code>Upstream\.base<\/code> <span class="q" data-mapping="author">author mapping — no Lean evidence · no checked revision<\/span><\/dd>/)
  assert.doesNotMatch(doc, /<dt>Uses<\/dt><dd>[^<]*revision [0-9a-f]{12}/, 'no revision is ever given to a mapping')
})
