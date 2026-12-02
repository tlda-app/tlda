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
    row('P', { via: 'proof', depth: 1, parent: 'A', envName: 'Lemma', page: 9, clip: { page: 9, yTop: 0, yBottom: 5 }, line: 50 }),
    row('Q', { via: 'statement', depth: 2, parent: 'P', envName: 'Lemma', page: 9, clip: { page: 9, yTop: 6, yBottom: 9 }, line: 60 }),
    { key: 'S', via: 'lean', depth: 2, parent: 'P', repeat: true },
    row('U', { via: 'unreached', depth: 0, parent: null }),
  ],
}

test('what only a proof uses is folded under the result whose proof uses it', () => {
  const text = paperLeanMarkdown(record)
  const details = text.slice(text.indexOf('<details>'), text.indexOf('</details>'))
  assert.match(details, /<summary>Used in the proof of Theorem A · 2 items<\/summary>/)
  assert.match(details, /### <span id="lean-label-P" data-lean-label="P"><\/span>Lemma P · p\. 9 · used in proof/)
  assert.match(details, /### <span id="lean-label-Q" data-lean-label="Q"><\/span>Lemma Q · p\. 9 · used in proof/)
  // A statement dependency stays on its own page, outside the fold.
  assert.ok(!details.includes('Assumption S'))
  assert.match(text, /### <span id="lean-label-S" data-lean-label="S"><\/span>Assumption S/)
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
  for (const [line, number] of anchored) assert.match(line, new RegExp(`<span class="line" data-source-line="${number}">`))
})
