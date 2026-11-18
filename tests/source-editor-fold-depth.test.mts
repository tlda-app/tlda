import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { foldEffect, foldedRanges, codeFolding } from '@codemirror/language'
import { depthFoldRanges, structuralFolds } from '../src/shapes/source-editor-fold'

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

test('depth 4 shows sub-bullets while folding deeper bullets and keeping chunks folded', () => {
  const ranges=depthFoldRanges(state,4).ranges.map(r=>[state.doc.lineAt(r.from).number,state.doc.lineAt(r.to).number])
  assert.deepEqual(ranges,[[10,12],[18,19]])
})

test('Outline depth 4 matches Preview by exposing the whole nested beat hierarchy', () => {
  const state=EditorState.create({doc:'# Section\n## Slide\n- Parent\n  - Child\n    - Grandchild\n',extensions:[markdown()]})
  const coversGrandchild=(r:{from:number;to:number})=>r.from<state.doc.line(5).from&&r.to>=state.doc.line(5).to
  assert.ok(depthFoldRanges(state,4).ranges.some(coversGrandchild),'Raw retains its existing sub-bullet depth')
  assert.ok(!depthFoldRanges(state,4,{separateNotes:true}).ranges.some(coversGrandchild))
})

test('Notes shows editable note contents at slide depth without opening ordinary slide bodies', () => {
  const hidden=depthFoldRanges(state,2,{separateNotes:true}).ranges
  const shown=depthFoldRanges(state,2,{separateNotes:true,showNotes:true}).ranges
  const coversNote=(r:{from:number;to:number})=>r.from<state.doc.line(18).from&&r.to>=state.doc.line(18).to
  assert.ok(hidden.some(coversNote))
  assert.ok(!shown.some(coversNote))
  assert.ok(shown.some(r=>r.from===state.doc.line(3).to),'ordinary slide body remains folded')
})

test('section Notes exposes only section notes, and their surrounding folds survive an edit', () => {
  let state = EditorState.create({ doc: '# Section\n\nIntro\n\n::: {.notes}\nSection note\n:::\n\n## Slide\nBody\n::: {.notes}\nSlide note\n:::\n',
    extensions: [markdown({ base: markdownLanguage }), codeFolding(), structuralFolds] })
  const ranges = depthFoldRanges(state, 1, { separateNotes: true, showNotes: true }).ranges
  const covers = (line: number) => ranges.some(r => r.from < state.doc.line(line).from && r.to >= state.doc.line(line).to)
  assert.equal(covers(3), true)
  assert.equal(covers(6), false)
  assert.equal(covers(12), true)
  state = state.update({ effects: ranges.map(r => foldEffect.of(r)) }).state
  state = state.update({ changes: { from: state.doc.line(6).to, insert: ' edited' }, userEvent: 'input.type' }).state
  assert.equal(foldedRanges(state).size, ranges.length)
  assert.match(state.doc.line(6).text, /edited$/)
})

test('Notes reveals nested note text at bullet depths', () => {
  for (const depth of [3, 4] as const) {
    const shown = depthFoldRanges(state, depth, { separateNotes: true, showNotes: true }).ranges
    assert.ok(!shown.some(r => r.from < state.doc.line(19).from && r.to >= state.doc.line(19).to))
  }
})

test('section boundaries ignore heading-looking R comments for slide depth and section Notes', () => {
  const source='# Section\n```{r}\n## code comment\ninvisible_setup()\n```\nIntroductory beat\n::: {.notes}\nSection note\n:::\n## Actual slide\n- Body\n::: {.notes}\nSlide note\n:::\n'
  const state=EditorState.create({doc:source,extensions:[markdown(),codeFolding(),structuralFolds]})
  for (const depth of [1,2] as const) for (const showNotes of [false,true]) {
    const ranges=depthFoldRanges(state,depth,{separateNotes:true,showNotes}).ranges
    const covers=(line:number)=>ranges.some(r=>r.from<state.doc.line(line).from&&r.to>=state.doc.line(line).to)
    assert.equal(covers(6),true,`introduction collapses at depth ${depth}, Notes ${showNotes}`)
    assert.equal(covers(8),!showNotes,`section note follows Notes at depth ${depth}`)
    assert.equal(covers(10),depth===1,'only the actual slide heading ends the introduction')
    if(depth===1) assert.equal(covers(13),true,'slide notes stay inside the collapsed section')
    if(showNotes) {
      const folded=state.update({effects:ranges.map(r=>foldEffect.of(r))}).state
      const edited=folded.update({changes:{from:state.doc.line(8).to,insert:' edited'},userEvent:'input.type'}).state
      assert.equal(foldedRanges(edited).size,ranges.length,'section folds survive an edit to the visible note')
    }
  }
})
