import test from 'node:test'
import assert from 'node:assert/strict'
import { paperLeanMarkdown } from './paper-lean.mjs'

const row = (key, extra) => ({ key, target: 'main', label: key, kind: 'claim', envName: 'Theorem', number: key, page: 1, file: 'main.tex', line: 1,
  clip: { page: 1, yTop: 0, yBottom: 10 }, lean: { pairing: 'none', blocks: [], fields: [], leanOnly: [], hiddenFields: [] }, ...extra })

const record = {
  revision: 'a'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 5,
  rows: [
    row('A', { via: 'body', depth: 0, parent: null, line: 1, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [],
      blocks: [{ kind: 'theorem', name: 'thmA', path: 'checks/A.lean', startLine: 7, part: null, source: '', declaration: null,
        check: { status: 'checked', statement: 'True', assumes: [] } }] } }),
    row('S', { via: 'statement', depth: 1, parent: 'A', kind: 'assumption', envName: 'Assumption', line: 5 }),
    row('P', { target: 'companion', via: 'proof', depth: 1, parent: 'A', envName: 'Lemma', page: 9, clip: { page: 9, yTop: 0, yBottom: 5 }, line: 50 }),
    row('Q', { via: 'statement', depth: 2, parent: 'P', envName: 'Lemma', page: 9, clip: { page: 9, yTop: 6, yBottom: 9 }, line: 60 }),
    { key: 'S', via: 'lean', depth: 2, parent: 'P', repeat: true },
    row('U', { via: 'unreached', depth: 0, parent: null }),
  ],
}

test('what only a proof uses is folded under the result whose proof uses it', () => {
  const text = paperLeanMarkdown(record)
  const details = text.slice(text.indexOf('<details>'), text.indexOf('</details>'))
  assert.match(details, /<summary>Used in the proof of Theorem A · 2 items<\/summary>/)
  assert.match(details, /### <span id="lean-label-P" data-lean-label="P" data-lean-target="companion"><\/span>Lemma P · p\. 9 · used in proof/)
  assert.match(details, /### <span id="lean-label-Q" data-lean-label="Q" data-lean-target="main"><\/span>Lemma Q · p\. 9 · used in proof/)
  // A statement dependency stays on its own page, outside the fold.
  assert.ok(!details.includes('Assumption S'))
  assert.match(text, /### <span id="lean-label-S" data-lean-label="S" data-lean-target="main"><\/span>Assumption S/)
  // Nothing a body result does not reach is listed.
  assert.ok(!text.includes('Theorem U'))
  assert.match(text, /2 items used only in proofs are folded/)
})

test("a section's height before it renders counts what shows, and not what is folded", async () => {
  const { estimateSectionHeight } = await import('./paper-lean.mjs')
  const shown = estimateSectionHeight('## p. 1\n\n### Theorem 1\n\n```lean\na\nb\n```\n')
  const withFold = estimateSectionHeight('## p. 1\n\n### Theorem 1\n\n```lean\na\nb\n```\n<details>\n<summary>Used in the proof</summary>\n\n' + '### Lemma\n\ntext\n'.repeat(50) + '</details>\n')
  assert.ok(shown < 400)
  assert.equal(withFold, shown + 30)
})

test('Lean is drawn as the app draws Lean, flat and coloured, with clickable quiet file:line', () => {
  const text = paperLeanMarkdown(record)
  assert.match(text, /<pre style="[^"]*background: transparent[^"]*"><code class="language-lean"><span class="line"[^>]*>/)
  assert.ok(!text.includes('```'))
  assert.match(text, /\*\*thmA\*\* · theorem · <span role="button" tabindex="0" data-lean-file="checks\/A\.lean" data-lean-line="7"[^>]*color: #6a737d; font-size: 0\.85em;[^>]*>checks\/A\.lean:7<\/span>/)
})

test('HTML-coloured Lean lines do not inflate estimateSectionHeight through span markup', async () => {
  const { estimateSectionHeight } = await import('./paper-lean.mjs')
  const colouredLine = '<span class="line" data-source-line="10">' + '<span style="color:#C0607A">∀</span><span style="color:#222222"> x </span>'.repeat(12) + '</span>'
  const md = ['<main>', '', '## p. 17', '', '### Theorem 3.1', '', `<pre><code>${colouredLine}`, ...Array(9).fill(colouredLine), '</code></pre>', '', '</main>'].join('\n')
  const height = estimateSectionHeight(md)
  // 10 lines of Lean code (~200px) plus heading (~84px) plus base (~60px) should stay well under 500px;
  // counting raw HTML markup as wrapped prose previously returned > 2000px.
  assert.ok(height > 200 && height < 500, `expected height in (200, 500), got ${height}`)
})

test("a section is wrapped in <main>, so its page reports the content's height", async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  for (const section of paperLeanSections(record)) assert.match(section.markdown, /^<main>\n\n[\s\S]*\n\n<\/main>$/)
})

test('each Lean line carries the data-source-line of its own line in the section', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const [section] = paperLeanSections(record)
  const lines = section.markdown.split('\n')
  const anchored = lines.map((line, i) => [line, i + 1]).filter(([line]) => line.includes('<span class="line"'))
  assert.ok(anchored.length > 0)
  for (const [line, number] of anchored) assert.match(line, new RegExp(`<span class="line" data-source-line="${number}"`))
})

test('bundled structures fold inline, long Lean wraps, prefixes shorten, boilerplate dims, external hypotheses surface, and unbacked equations compact', async () => {
  const { paperLeanSections, shortenLeanNamespaces } = await import('./paper-lean.mjs')
  assert.equal(
    shortenLeanNamespaces('Demo.Checks.Foo → Demo.Sub.Bar → Mathlib.Baz', 'Demo'),
    'Foo → Bar → Mathlib.Baz',
  )
  assert.equal(
    shortenLeanNamespaces('Demo.A.Same → Demo.B.Same', 'Demo'),
    'A.Same → B.Same',
  )
  const richRecord = {
    revision: 'b'.repeat(40),
    targets: [{ target: 'main', root: 'main.tex' }],
    reached: 3,
    rows: [
      row('eq:one', { kind: 'equation', envName: 'Eq.', number: '3.14', page: 23, line: 10, clip: { page: 23, yTop: 10, yBottom: 20 } }),
      row('eq:two', { kind: 'equation', envName: 'Eq.', number: '3.15', page: 23, line: 20, clip: { page: 23, yTop: 25, yBottom: 35 } }),
      row('cor:two-way', {
        via: 'body', depth: 0, parent: null, envName: 'Corollary', number: '3.3', page: 23, line: 30,
        clip: { page: 23, yTop: 40, yBottom: 80 },
        lean: {
          pairing: 'paired',
          fields: [],
          hiddenFields: [{ structure: 'TwoWayRow', field: 'mV', comment: 'Lean convention (not printed)' }],
          leanOnly: [{ name: 'MeasurableSelection', role: 'hypothesis', path: 'checks/Hypotheses.lean', line: 1146, doc: 'Kuratowski-Ryll-Nardzewski' }],
          blocks: [
            {
              kind: 'theorem', name: 'corollary32', path: 'checks/Corollaries.lean', startLine: 35, part: null, source: '', declaration: null,
              check: {
                status: 'checked', name: 'PanelRevision.Checks.corollary32', assumes: [],
                statement: '∀ {Ω : ℕ → Type u_1} [inst : MeasurableSpace (Ω 0)]\n  (M : PanelRevision.Checks.TwoWayRow), PanelRevision.Checks.MeasurableSelection → True',
              },
            },
            {
              kind: 'structure', name: 'TwoWayRow', path: 'checks/Hypotheses.lean', startLine: 919, part: null, source: '',
              declaration: {
                line: 919,
                text: 'structure TwoWayRow where\n  -- ---- \\ref{cor:two-way} (b) ----\n  -- > $1/C \\le |\\psi| \\le C$\n  ψ : ℝ\n  mV : Measurable V -- Lean convention (not printed)',
              },
              fields: [{ name: 'ψ' }, { name: 'mV' }],
            },
          ],
        },
      }),
    ],
  }
  const [section] = paperLeanSections(richRecord)
  const md = section.markdown
  // Unbacked equations are compacted into one quiet line with anchors preserved.
  assert.match(md, /No separate Lean block: <span id="lean-label-eq-one" data-lean-label="eq:one" data-lean-target="main">Eq\. \(3\.14\)<\/span>, <span id="lean-label-eq-two" data-lean-label="eq:two" data-lean-target="main">Eq\. \(3\.15\)<\/span>/)
  assert.ok(!md.includes('### <span id="lean-label-eq-one"'))
  // External hypothesis surfaced with clickable file:line and hover docstring.
  assert.match(md, /assumed in Lean, not proved:.*data-lean-file="checks\/Hypotheses\.lean" data-lean-line="1146" title="Kuratowski-Ryll-Nardzewski \(checks\/Hypotheses\.lean:1146\)".*>MeasurableSelection<\/span>/)
  // Wrapped Lean code, shortened prefixes with full-name hover tooltips, hover-revealed boilerplate lines.
  assert.match(md, /white-space: pre-wrap; overflow-wrap: anywhere;/)
  assert.match(md, /<span class="lean-ns" title="PanelRevision\.Checks\.TwoWayRow">TwoWayRow<\/span>/)
  assert.match(md, /<span class="line lean-bp" data-source-line="\d+" title="Lean typeclass \/ implicit-variable plumbing \(hover to read clearly\)">.*MeasurableSpace/)
  // Bundled structure folded inline with raw TeX quote lines stripped and Lean convention field hover-dimmed.
  assert.match(md, /<summary><strong>TwoWayRow<\/strong> · bundled hypotheses · 2 fields<\/summary>/)
  assert.ok(!md.includes('-- > $1/C'))
  assert.match(md, /<span class="line lean-bp" data-source-line="\d+" title="Lean convention not printed in the paper \(hover to read clearly\)">.*mV/)
  // Hidden Lean conventions folded in <details>.
  assert.match(md, /<summary>1 Lean convention not printed in paper<\/summary>/)
})

test('claims show clickable Uses chips to referenced assumptions on other pages and render authored signatures with folded kernel types', async () => {
  const { paperLeanSections, authoredTheoremSignature } = await import('./paper-lean.mjs')
  const declText = [
    '/-- Linear representation for the positive-part dual estimator. -/',
    'theorem theorem31 (x : ℝ) (_odds : 0 < x) : -- (a)',
    '    let _ : True := by',
    '      trivial',
    '    -- > printed equation',
    '    0 < x := by',
    '  exact _odds',
  ].join('\n')
  const sig = authoredTheoremSignature(declText)
  assert.match(sig, /theorem theorem31 \(x : ℝ\) \(_odds : 0 < x\) : -- \(a\)/)
  assert.ok(!sig.includes('exact _odds'), 'proof body stripped')
  assert.ok(!sig.includes('-- > printed equation'), 'raw quote lines stripped')

  const multiPage = {
    revision: 'c'.repeat(40),
    targets: [{ target: 'main', root: 'main.tex' }],
    reached: 2,
    rows: [
      row('thm:main', {
        via: 'body', depth: 0, parent: null, envName: 'Theorem', number: '3.1', page: 17, line: 100,
        clip: { page: 17, yTop: 10, yBottom: 60 },
        lean: {
          pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [],
          blocks: [{
            kind: 'theorem', name: 'theorem31', path: 'checks/Main.lean', startLine: 40, part: null, source: '',
            declaration: { line: 39, text: declText },
            check: { status: 'checked', name: 'Demo.Checks.theorem31', statement: 'have x := ⋯;\nTrue', assumes: [] },
          }],
        },
      }),
      row('as:dgp', {
        via: 'statement', depth: 1, parent: 'thm:main', kind: 'assumption', envName: 'Assumption', number: '2.2', page: 8, line: 20,
        clip: { page: 8, yTop: 10, yBottom: 40 },
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [{ kind: 'structure', name: 'OutcomeRow', path: 'checks/H.lean', startLine: 10, source: '', declaration: { line: 10, text: 'structure OutcomeRow where\n  x : Nat' }, fields: [] }] },
      }),
    ],
  }
  const sections = paperLeanSections(multiPage)
  const p17 = sections.find(s => s.page === 17)
  assert.ok(p17)
  assert.match(p17.markdown, /data-lean-jump-label="as:dgp" data-lean-jump-target="main" data-lean-jump-page="8" data-lean-from="Theorem 3\.1"[^>]*>Assumption 2\.2 · p\. 8<\/span>/)
  assert.match(p17.markdown, /<p class="lean-doc">Linear representation for the positive-part dual estimator\.<\/p>/)
  // Authored signature appears up front (with `let _ :` dimmed) and kernel type folds cleanly underneath.
  assert.match(p17.markdown, /class="line lean-bp" data-source-line="\d+" title="Lean instance \/ probability-measure wiring \(hover to read clearly\)"/)
  assert.match(p17.markdown, /<summary>Kernel-elaborated type<\/summary>/)
  assert.match(p17.markdown, /class="line lean-bp" data-source-line="\d+" title="Lean proof-term witness abbreviated by the pretty-printer \(hover to read clearly\)"/)
})
