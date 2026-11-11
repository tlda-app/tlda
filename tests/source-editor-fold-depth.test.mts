import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { depthFoldRanges } from '../src/shapes/source-editor-fold'

const deck = [
  '# Section one',          // 1
  '',                       // 2
  '## Slide A',             // 3
  '',                       // 4
  '- top a',                // 5
  '  - nested a1',          // 6
  '  - nested a2',          // 7
  '- top b',                // 8
  '',                       // 9
  '```{r}',                 // 10
  'plot(1)',                // 11
  '```',                    // 12
  '',                       // 13
  '## Slide B',             // 14
  '',                       // 15
  '::: {.notes}',           // 16
  '- top c',                // 17
  '  - nested c1',          // 18
  '    - deeper c2',        // 19
  ':::',                    // 20
  '',                       // 21
  '# Section two',          // 22
  '',                       // 23
  '## Slide C',             // 24
  'text',                   // 25
].join('\n')

const state = EditorState.create({ doc: deck, extensions: [markdown({ base: markdownLanguage })] })
const lines = (depth: 1 | 2 | 3) => depthFoldRanges(state, depth).ranges
  .map(r => [state.doc.lineAt(r.from).number, state.doc.lineAt(r.to).number])

test('depth 1 folds each section, through its last line before the next section', () => {
  assert.deepEqual(lines(1), [[1, 20], [10, 12], [22, 25]])
})

test('depth 2 folds each slide to its title', () => {
  assert.deepEqual(lines(2), [[3, 12], [10, 12], [14, 20], [24, 25]])
})

test('depth 3 folds each top bullet that has bullets under it, nothing deeper, and never a div closing fence', () => {
  assert.deepEqual(lines(3), [[5, 7], [10, 12], [17, 19]])
})
