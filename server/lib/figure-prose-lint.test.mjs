import assert from 'node:assert/strict'
import test from 'node:test'
import { changedLinesByFile, createFigureProseMemory, figureProseChanges, figuresIn } from './figure-prose-lint.mjs'

const deck = [
  '## Power', // 1
  '', // 2
  'The point: larger samples narrow the interval.', // 3
  '', // 4
  '```{r}', // 5
  '#| label: fig-power', // 6
  'plot(power)', // 7
  '```', // 8
  '', // 9
  'This shows the curve rising.', // 10
  '', // 11
  '## Far away', // 12
].join('\n')

test('a labelled chunk is a figure; the diff names the lines it touched', () => {
  assert.deepEqual(figuresIn(deck, 'decks/d.qmd').figures, [{ start: 5, end: 8, label: 'fig-power' }])
  const diff = [
    'diff --git a/decks/d.qmd b/decks/d.qmd', '--- a/decks/d.qmd', '+++ b/decks/d.qmd',
    '@@ -7 +7 @@', '-plot(old)', '+plot(power)', '@@ -10 +10 @@', '-This proves it.', '+This shows the curve rising.',
  ].join('\n')
  assert.deepEqual([...changedLinesByFile(diff).get('decks/d.qmd')], [7, 10])
})

test('changing the figure and the prose beside it in one save asks once', () => {
  const memory = createFigureProseMemory({ now: () => 0 })
  const changes = figureProseChanges({ file: 'decks/d.qmd', text: deck, changed: new Set([7, 10]) })
  const found = memory({ project: 'p', agent: 'fleet:writer', changes })
  assert.equal(found.length, 1)
  assert.match(found[0].text, /fig-power in decks\/d\.qmd.*line 10.*What does that text change do\?/)
  assert.deepEqual(memory({ project: 'p', agent: 'fleet:writer', changes }), [], 'asked once per window')
})

test('the figure in one save and its prose in the next is both, recently', () => {
  let t = 0
  const memory = createFigureProseMemory({ now: () => t })
  assert.deepEqual(memory({ project: 'p', agent: 'fleet:writer', changes: figureProseChanges({ file: 'decks/d.qmd', text: deck, changed: new Set([7]) }) }), [])
  t = 5 * 60 * 1000
  assert.equal(memory({ project: 'p', agent: 'fleet:writer', changes: figureProseChanges({ file: 'decks/d.qmd', text: deck, changed: new Set([3]) }) }).length, 1)
})

test('prose alone, a figure alone, another agent, or prose far away asks nothing', () => {
  const memory = createFigureProseMemory({ now: () => 0 })
  const ask = changed => memory({ project: 'p', agent: 'fleet:a', changes: figureProseChanges({ file: 'decks/d.qmd', text: deck, changed }) })
  assert.deepEqual(ask(new Set([10])), [])
  const other = createFigureProseMemory({ now: () => 0 })
  other({ project: 'p', agent: 'fleet:a', changes: figureProseChanges({ file: 'decks/d.qmd', text: deck, changed: new Set([7]) }) })
  assert.deepEqual(other({ project: 'p', agent: 'fleet:b', changes: figureProseChanges({ file: 'decks/d.qmd', text: deck, changed: new Set([10]) }) }), [])
  const far = [deck, ...Array(20).fill('filler'), 'Unrelated prose.'].join('\n')
  const lone = createFigureProseMemory({ now: () => 0 })
  assert.deepEqual(lone({ project: 'p', agent: 'fleet:a', changes: figureProseChanges({ file: 'decks/d.qmd', text: far, changed: new Set([7, 33]) }) }), [])
})

test('a LaTeX figure environment counts', () => {
  const tex = ['As the figure shows, it rises.', '\\begin{figure}', '\\includegraphics{p}', '\\label{fig:p}', '\\end{figure}'].join('\n')
  const memory = createFigureProseMemory({ now: () => 0 })
  const found = memory({ project: 'p', agent: 'fleet:a', changes: figureProseChanges({ file: 'main.tex', text: tex, changed: new Set([1, 3]) }) })
  assert.match(found[0]?.text || '', /fig:p in main\.tex/)
})
