import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSymbolicBlocks, maskLeanNonCode, texReadingScopes, matchReadingQuotes } from './symbolic-reading.mjs'

const check = (source, label, quotes) => {
  const parsed = texReadingScopes(source)
  const definitions = parsed.labels.filter(row => row.label === label)
  assert.equal(definitions.length, 1)
  return matchReadingQuotes(parsed.text, definitions[0].ranges, quotes.map(quote => ({ quote })))
}

test('Lean authored blocks retain declarations and ignore nested comments and strings', () => {
  const lean = String.raw`/- nested /- -- ---- \ref{fake} ---- -/ -/
def s := "-- ---- \ref{string} ----"
-- ---- \ref{lemma:a} (i) ----
-- > x = x
lemma authored (x : Nat) : x = x := rfl
-- ---- \ref{eq:b} ----
-- Commentary without a quoted passage.
`
  const blocks = parseSymbolicBlocks(lean)
  assert.deepEqual(blocks.map(b => b.label), ['lemma:a', 'eq:b'])
  assert.equal(blocks[0].quotes[0].quote, 'x = x')
  assert.match(blocks[0].text, /lemma authored/)
  assert.equal(blocks[1].quotes.length, 0)
  assert.equal(maskLeanNonCode(lean).includes('fake'), false)
})

test('sentence after a labelled equation belongs to its surrounding proof subsection', () => {
  const sentence = String.raw`Adding zero preserves the value $x + 0 = x$.`
  const source = String.raw`\subsection{Proof of Lemma~\ref{lemma:identity}}
\begin{equation}
\label{eq:identity}
x = x
\end{equation}
` + sentence + String.raw`
\subsection{Unrelated}
` + sentence
  const result = check(source, 'eq:identity', [sentence])
  assert.equal(result.status, 'matched')
  assert.equal(result.quotes[0].occurrences, 1)
  assert.equal(result.quotes[0].sourceLine, 6)
})

test('separate explicitly titled and adjacent proofs associate to their defining label', () => {
  for (const title of ['', String.raw`[Proof of Lemma~\ref{lemma:a}]`]) {
    const source = String.raw`\begin{lemma}\label{lemma:a}Statement.\end{lemma}
\begin{proof}` + title + String.raw`Desired sentence.\end{proof}
\begin{lemma}\label{lemma:b}Other.\end{lemma}
\begin{proof}Wrong sentence.\end{proof}`
    assert.equal(check(source, 'lemma:a', ['Desired sentence.']).status, 'matched')
    assert.equal(check(source, 'lemma:a', ['Wrong sentence.']).status, 'differs')
    assert.equal(check(source, 'lemma:b', ['Desired sentence.']).status, 'differs')
    assert.equal(check(source, 'lemma:b', ['Wrong sentence.']).status, 'matched')
  }
})

test('quotes must have one ordered placement outside comments within the identified block', () => {
  const source = String.raw`\begin{lemma}\label{a}
First. Second. First.
% Comment only. \label{fake}
\end{lemma}
\begin{lemma}\label{b}Outside.\end{lemma}`
  assert.equal(check(source, 'a', ['First.']).status, 'unplaced')
  assert.equal(check(source, 'a', ['First.', 'Second.']).status, 'matched')
  assert.equal(check(source, 'a', ['Second.', 'First.', 'Second.']).status, 'unplaced')
  for (const quote of ['Outside.', 'Comment only.', 'Different.']) {
    const result = check(source, 'a', [quote])
    assert.equal(result.status, 'differs')
    assert.equal(result.quotes[0].paperText, undefined)
    assert.ok(result.reason)
  }
  assert.equal(check(source, 'a', []).status, 'commentary')
  assert.equal(texReadingScopes(source).labels.some(l => l.label === 'fake'), false)
})


test('dense repeated quotes with impossible suffixes finish without combinatorial enumeration', () => {
  const source = String.raw`\begin{lemma}\label{dense}` + 'x '.repeat(100) + String.raw`\end{lemma}`
  assert.equal(check(source, 'dense', [...Array(50).fill('x'), 'absent']).status, 'differs')
  assert.equal(check(source, 'dense', Array(101).fill('x')).status, 'unplaced')
})


test('document environment cannot broaden a section label into other sections', () => {
  const source = String.raw`\begin{document}
\section{First}\label{sec:first}First text.
\section{Second}\label{sec:second}Unrelated text.
\end{document}`
  assert.equal(check(source, 'sec:first', ['First text.']).status, 'matched')
  assert.equal(check(source, 'sec:first', ['Unrelated text.']).status, 'differs')
})


test('line wrapping normalizes whitespace without joining separate TeX words', () => {
  const source = String.raw`\begin{lemma}\label{a}alpha
 beta.\end{lemma}`
  assert.equal(check(source, 'a', ['alpha beta.']).status, 'matched')
  assert.equal(check(source, 'a', ['alphabeta.']).status, 'differs')
})

test('a uniquely identifiable changed symbol localizes only its passage', () => {
  const paper = 'Then $x + y = z$ holds.'
  const quote = 'Then $x - y = z$ holds.'
  const source = String.raw`\begin{lemma}\label{a}Unrelated introduction. ` + paper + String.raw` Unrelated conclusion.\end{lemma}`
  const result = check(source, 'a', [quote])
  assert.equal(result.status, 'differs')
  assert.equal(result.paperText, undefined)
  assert.equal(result.quotes[0].paperText, paper)
  assert.equal(result.quotes[0].placement, 'nearby')
  assert.deepEqual(result.quotes[0].paperChanges.map(r => paper.slice(r.start, r.end)), ['+'])
  assert.deepEqual(result.quotes[0].quoteChanges.map(r => quote.slice(r.start, r.end)), ['-'])
})

test('equal nearest candidates and out-of-scope passages stay honestly unplaced', () => {
  const paper = 'Then $x + y = z$ holds.', quote = 'Then $x - y = z$ holds.'
  for (const body of [paper + ' ' + paper, 'A different statement.']) {
    const source = String.raw`\begin{lemma}\label{a}` + body + String.raw`\end{lemma}\begin{lemma}\label{b}` + paper + String.raw`\end{lemma}`
    const result = check(source, 'a', [quote])
    assert.equal(result.status, 'differs')
    assert.equal(result.paperText, undefined)
    assert.equal(result.quotes[0].paperText, undefined)
    assert.ok(result.reason)
  }
})

test('localized command substitutions and insertions preserve raw TeX offsets', () => {
  for (const [paper, quote, paperChanged, quoteChanged] of [
    [String.raw`Hence $\alpha + y = z$ holds.`, String.raw`Hence $\beta + y = z$ holds.`, [String.raw`\alpha`], [String.raw`\beta`]],
    ['Hence $x + y = z$ holds.', 'Hence $x + y = z + 1$ holds.', [], ['+', '1']],
  ]) {
    const result = check(String.raw`\begin{lemma}\label{a}` + paper + String.raw`\end{lemma}`, 'a', [quote])
    assert.equal(result.status, 'differs')
    const placed = result.quotes[0]
    assert.equal(placed.paperText, paper)
    assert.deepEqual(placed.paperChanges.map(r => paper.slice(r.start, r.end)), paperChanged)
    assert.deepEqual(placed.quoteChanges.map(r => quote.slice(r.start, r.end)), quoteChanged)
  }
})

test('changed passages cannot reorder quotes or join separate scope ranges', () => {
  const sentence = 'Hence $x + y = z$ holds.'
  const source = String.raw`\begin{lemma}\label{a}` + sentence + ' Final sentence.' + String.raw`\end{lemma}`
  const reversed = check(source, 'a', ['Final sentence.', 'Hence $x - y = z$ holds.'])
  assert.equal(reversed.status, 'differs')
  assert.match(reversed.reason, /authored order/)
  assert.ok(reversed.quotes.every(q => q.paperText === undefined))
  const split = matchReadingQuotes(sentence, [{ start: 0, end: 8 }, { start: 8, end: sentence.length }], [{ quote: 'Hence $x - y = z$ holds.' }])
  assert.equal(split.quotes[0].paperText, undefined)
})

test('short or substantially rewritten text never fabricates a passage', () => {
  for (const quote of ['x - y', 'A completely different sentence with another conclusion.']) {
    const result = check(String.raw`\begin{lemma}\label{a}Hence $x + y = z$ holds.\end{lemma}`, 'a', [quote])
    assert.equal(result.status, 'differs')
    assert.equal(result.quotes[0].paperText, undefined)
  }
})
