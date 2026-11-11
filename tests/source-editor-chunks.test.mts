import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { rChunkRanges } from '../src/shapes/source-editor-chunks'

test('R chunks are found by their fences, each body ending at its own closing fence', () => {
  const doc = [
    '## A slide',
    '```{r}',
    '#| label: a',
    'plot(1)',
    '```',
    '',
    '```python',
    'x = 1',
    '```',
    '````{r label, echo=FALSE}',
    '```',
    '````',
    '```{r}',
    'unclosed',
  ].join('\n')
  const state = EditorState.create({ doc })
  const lines = rChunkRanges(state).map(r => [state.doc.lineAt(r.from).number, state.doc.lineAt(r.to).number])
  assert.deepEqual(lines, [[2, 5], [10, 12]])
})
