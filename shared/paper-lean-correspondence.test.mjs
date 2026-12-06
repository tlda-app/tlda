import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { citedLabels, paperLeanCorrespondence } from './paper-lean-correspondence.mjs'

const files = {
  'paper/main.tex': String.raw`\documentclass{article}
\externaldocument[sup:]{supplement}
\begin{document}
\input{sections/model}
\section{Results}
\begin{theorem}[Representation]\label{thm:main}
Suppose Assumptions~\ref{as:a}--\ref{as:c} and the conditions of Appendix~\ref{app:conds} hold. Then $X = Y$.
\end{theorem}
\begin{proof}
By Lemma~\ref{lem:local}.
\end{proof}
\begin{lemma}\label{lem:local}
A local fact.
\end{lemma}
\appendix
\section{Conditions}\label{app:conds}
This section refers to Theorem~\ref{thm:main} in passing.
\begin{assumption}\label{as:d}
A fourth condition.
\end{assumption}
\begin{lemma}\label{lem:appendix-only}
Nobody in the body needs this.
\end{lemma}
\end{document}
`,
  'paper/sections/model.tex': String.raw`\section{Model}
\begin{assumption}\label{as:a}
First.
\end{assumption}
\begin{assumption}\label{as:b}
Second.
\end{assumption}
% \begin{assumption}\label{as:commented} Not real. \end{assumption}
\begin{assumption}\label{as:c}
Third.
\end{assumption}
`,
  'paper/supplement.tex': String.raw`\documentclass{article}
\externaldocument[main:]{main}
\begin{document}
\begin{proof}[Proof of Theorem~\ref{main:thm:main}]
By Proposition~\ref{prop:engine}.
\end{proof}
\begin{proposition}\label{prop:engine}
The engine.
\end{proposition}
\end{document}
`,
}
const read = file => files[file] ?? null

const theoremMap = {
  'thm:main': { envName: 'Theorem', number: '3.1', page: 5, title: 'Representation' },
  'lem:local': { envName: 'Lemma', number: '3.2', page: 5 },
  'as:a': { envName: 'Assumption', number: '2.1', page: 2 },
  'as:b': { envName: 'Assumption', number: '2.2', page: 2 },
  'as:c': { envName: 'Assumption', number: '2.3', page: 3 },
  'as:d': { envName: 'Assumption', number: 'A.1', page: 9 },
  'app:conds': { number: 'A', page: 9 },
  'lem:appendix-only': { envName: 'Lemma', number: 'A.2', page: 9 },
}

const lean = `import Mathlib

/-- A published result taken as a hypothesis. -/
def Selection : Prop := ∀ n : ℕ, 0 ≤ n

-- ---- \\ref{as:b} ----
-- > Second.
structure Second : Prop where
  pos : 0 < 1  -- as:b(a)
  wiring : True  -- Lean convention (not printed)

-- ---- \\ref{thm:main} hypotheses ----
-- > Suppose
structure Conditions : Prop where
  fourth : True  -- as:d: the fourth condition

-- ---- \\ref{thm:main} ----
-- > Then $X = Y$.
theorem main (h : Conditions) (s : Second) (sel : Selection) : True := trivial

-- ---- \\ref{lem:local} ----
-- > A local fact.
structure LocalFact : Prop where
  holds : True
`
const companion = { file: 'checks/Main.lean', content: lean }
const sha = createHash('sha256').update(lean).digest('hex')
const record = JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: companion.file, sha256: sha, ok: true, checkedAt: '2026-12-01T00:00:00Z',
  endpoints: [{ label: 'thm:main', name: 'main', statement: 'Conditions → Second → Selection → True', axioms: ['propext'], sorry: false }] })

const run = () => paperLeanCorrespondence({
  targets: [
    { target: 'main', root: 'paper/main.tex', read, theoremMap, body: true },
    { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} },
  ],
  companions: [companion], records: new Map([[companion.file, record]]),
})
const at = (rows, label) => rows.find(row => !row.repeat && row.label === label)

test('a cited range of assumptions includes every assumption between its ends', () => {
  assert.deepEqual(citedLabels(String.raw`Assumptions~\ref{as:a}--\ref{as:c} and~\ref{app:x}`), [{ from: 'as:a', to: 'as:c' }, { label: 'app:x' }])
  const rows = run().rows
  const cited = rows.filter(row => row.parent === 'main\u0000thm:main' && row.via === 'statement').map(row => row.label)
  assert.deepEqual(cited.slice(0, 3), ['as:a', 'as:b', 'as:c'])
  assert.equal(at(rows, 'as:commented'), undefined)
})

test('body results come first; appendix items nobody reaches come after them', () => {
  const { rows, reached } = run()
  assert.equal(rows[0].label, 'thm:main')
  assert.equal(rows[0].via, 'body')
  const unreached = rows.slice(reached).map(row => row.label)
  assert.ok(unreached.includes('lem:appendix-only'))
  assert.ok(!rows.slice(0, reached).some(row => row.label === 'lem:appendix-only'))
})

test('a cited appendix section contributes its assumptions, not what its prose cites', () => {
  const rows = run().rows
  const section = at(rows, 'app:conds')
  assert.equal(section.kind, 'section')
  const members = rows.filter(row => row.parent === section.key)
  assert.deepEqual(members.map(row => [row.label, row.via]), [['as:d', 'section']])
})

test('proof dependencies are marked, including a proof in another document that names the result', () => {
  const rows = run().rows
  const byProof = rows.filter(row => row.parent === 'main\u0000thm:main' && row.via === 'proof').map(row => row.label)
  assert.deepEqual(byProof.sort(), ['lem:local', 'prop:engine'])
})

test('pairing is kind to kind and a gap is named, not filled', () => {
  const rows = run().rows
  assert.equal(at(rows, 'thm:main').lean.pairing, 'paired')
  assert.equal(at(rows, 'thm:main').lean.blocks.find(b => b.kind === 'theorem').check.status, 'checked')
  assert.equal(at(rows, 'as:b').lean.pairing, 'paired')
  assert.deepEqual(at(rows, 'as:b').lean.fields.map(f => [f.structure, f.field, f.part]), [['Second', 'pos', 'a']])
  assert.equal(at(rows, 'as:d').lean.pairing, 'fields')
  assert.equal(at(rows, 'as:a').lean.pairing, 'none')
  assert.equal(at(rows, 'lem:local').lean.pairing, 'kind-mismatch')
})

test('a hypothesis Lean takes that no paper label heads is listed as assumed in Lean', () => {
  const main = at(run().rows, 'thm:main')
  assert.deepEqual(main.lean.leanOnly.map(item => [item.name, item.role]), [['Selection', 'hypothesis']])
  assert.match(main.lean.leanOnly[0].doc, /published result/)
  const second = at(run().rows, 'as:b')
  assert.deepEqual(second.lean.hiddenFields.map(f => f.field), ['wiring'])
})

test('a stale record is reported as stale, not checked', () => {
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [{ ...companion, content: lean + '\n' }], records: new Map([[companion.file, record]]),
  }).rows
  assert.equal(at(rows, 'thm:main').lean.blocks.find(b => b.kind === 'theorem').check.status, 'stale')
})

test('borrowed hypotheses after a /-! section divider and parenthesized premises surface as leanOnly, while paper-labelled bundles and return-type conclusions do not', () => {
  const borrowedLean = `import Mathlib

-- ---- \\ref{as:b} ----
-- > Second.
structure Second : Prop where
  pos : 0 < 1

/-! ## Borrowed results -/

/-- Published selection theorem. -/
def MeasurableSelection (p : ℕ → ℕ) : Prop := ∀ n, 0 ≤ p n

/-- Published VC dimension bound. -/
def HalfspaceVC (p : ℕ → ℕ) : Prop := ∀ n, 0 ≤ p n

/-- Bundle of app:conds conditions. -/
structure CondsBundle : Prop where
  ok : True

/-- Return-type conclusion structure. -/
structure MainConclusions.{u} : Prop where
  done : True

-- ---- \\ref{thm:main} ----
-- > Then $X = Y$.
theorem main (b : CondsBundle) (s : Second) : MainConclusions := ⟨trivial⟩
`
  const comp = { file: 'checks/Borrowed.lean', content: borrowedLean }
  const bSha = createHash('sha256').update(borrowedLean).digest('hex')
  const bRec = JSON.stringify({
    version: 1,
    toolchain: 'leanprover/lean4:v4.36.0',
    file: comp.file,
    sha256: bSha,
    ok: true,
    checkedAt: '2026-12-01T00:00:00Z',
    endpoints: [{
      label: 'thm:main',
      name: 'Demo.Checks.main',
      statement: '∀ (b : Demo.Checks.CondsBundle), (Demo.Checks.MeasurableSelection fun n => n + 1) → (Demo.Checks.HalfspaceVC fun n => n + 1) → Demo.Checks.MainConclusions',
      axioms: ['propext'],
      sorry: false,
    }],
  })
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [comp],
    records: new Map([[comp.file, bRec]]),
  }).rows
  const main = at(rows, 'thm:main')
  assert.deepEqual(
    main.lean.leanOnly.map(item => [item.name, item.role]),
    [['MeasurableSelection', 'hypothesis'], ['HalfspaceVC', 'hypothesis']],
  )
})

test('indented field ref headers inside a structure do not truncate its fields or declaration text', () => {
  const indentedLean = `import Mathlib

-- ---- \\ref{as:b} ----
-- > Second.
structure FullRow where
  a : ℕ
  -- ---- \\ref{as:b} (b) ----
  -- > Second.
  b : ℕ
  c : ℕ
`
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [{ file: 'checks/Indented.lean', content: indentedLean }],
  }).rows
  const second = at(rows, 'as:b')
  const struct = second.lean.blocks.find(b => b.kind === 'structure')
  assert.deepEqual(struct.fields.map(f => f.name), ['a', 'b', 'c'])
  assert.match(struct.declaration.text, /c : ℕ/)
})

test('structures with their own inner ref headers do not inherit an earlier structure trailing indented header, and repeated tags on one field deduplicate', () => {
  const twoStructs = `import Mathlib

-- ---- \\ref{as:a} ----
-- > First.
structure FirstRow where
  -- ---- \\ref{as:b} ----
  -- > Second.
  x : ℕ  -- as:a
         -- as:a (c)

structure ThirdRow where
  -- ---- \\ref{as:c} ----
  -- > Third.
  z : ℕ
`
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [{ file: 'checks/TwoStructs.lean', content: twoStructs }],
  }).rows
  assert.ok(!at(rows, 'as:b').lean.blocks.some(b => b.name === 'ThirdRow'), 'ThirdRow should not leak onto as:b')
  assert.ok(at(rows, 'as:c').lean.blocks.some(b => b.name === 'ThirdRow'), 'ThirdRow should belong to its own inner ref as:c')
  assert.deepEqual(at(rows, 'as:a').lean.fields.map(f => [f.structure, f.field, f.part]), [['FirstRow', 'x', 'c']])
})

test('an environment the paper declares itself is the range of the theorem the map says it holds', async () => {
  const { paperItems } = await import('./paper-lean-correspondence.mjs')
  const filler = 'Prose that keeps the next label well away from any heading. '.repeat(6)
  const tex = String.raw`\documentclass{article}
\newtheorem{theoremprime}{Theorem}
\newtheorem{setting}{Setting}
\begin{document}
\section{Results}
${filler}
\begin{theoremprime}[Typicality]
\label{theorem:prime}
A statement under \ref{setting:panel}.
\end{theoremprime}
\begin{setting}[Panel model]
\label{setting:panel}
The panel has a fixed design.
\end{setting}
${filler}
\label{orphan}
\end{document}
`
  const theoremMap = {
    'theorem:prime': { label: 'theorem:prime', envName: 'Theorem', number: "1'" },
    'setting:panel': { label: 'setting:panel', envName: 'Setting', number: '1' },
    orphan: { label: 'orphan', envName: 'Theorem', number: '2' },
  }
  const read = path => path === 'paper.tex' ? tex : null
  const target = { target: 'paper', root: 'paper.tex', read, theoremMap, body: true }
  const scanned = paperItems(target)
  const prime = scanned.items.find(item => item.label === 'theorem:prime')
  assert.equal(prime?.kind, 'claim')
  assert.equal(prime.environment, 'theoremprime')
  assert.ok(tex.slice(prime.range.start, prime.range.end).startsWith('\\begin{theoremprime}'))
  // A label with no environment or heading to draw a range from is left out
  // and named; the correspondence for everything else still completes.
  assert.deepEqual(scanned.skipped, ['orphan'])
  const { rows, skipped } = paperLeanCorrespondence({ targets: [target], companions: [{
    file: 'checks/Panel.lean',
    content: '-- ---- \\ref{setting:panel} ----\nstructure Panel where\n  design : Nat',
  }] })
  assert.deepEqual(skipped, ['paper:orphan'])
  const setting = rows.find(row => row.label === 'setting:panel')
  assert.equal(setting?.kind, 'assumption')
  assert.equal(setting?.via, 'statement')
  assert.equal(setting?.lean.blocks[0]?.name, 'Panel')
})
