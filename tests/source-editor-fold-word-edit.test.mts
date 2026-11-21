import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { markdown } from '@codemirror/lang-markdown'
import { codeFolding, ensureSyntaxTree, foldEffect, foldedRanges } from '@codemirror/language'
import { structuralFolds } from '../src/shapes/source-editor-fold'

const source = '# Section\n\n## Slide\n\n- Each person gets their own coin.\n  - Heads, treated.\n\n```{r}\nplot(1)\n```\n'
function setup(section = false) {
  let state = EditorState.create({doc:source,extensions:[markdown(),codeFolding(),structuralFolds]})
  ensureSyntaxTree(state,state.doc.length,1000)
  state=state.update({effects:foldEffect.of({from:state.doc.line(section?1:8).to,to:state.doc.line(10).to})}).state
  assert.equal(foldedRanges(state).size,1)
  return {state}
}
function ranges(state:EditorState) {
  const result:Array<{from:number;to:number}>=[]
  foldedRanges(state).between(0,state.doc.length,(from,to)=>{result.push({from,to})})
  return result
}
test('ordinary bullet typing preserves the mapped section fold',()=>{
  const m=setup(true),pos=source.indexOf('person')+2
  const tr=m.state.update({changes:{from:pos,insert:'letters'},userEvent:'input.type'})
  assert.deepEqual(ranges(tr.state),ranges(m.state).map(r=>({from:tr.changes.mapPos(r.from,1),to:tr.changes.mapPos(r.to,-1)})))
})
test('ordinary deletion preserves the mapped chunk fold',()=>{
  const m=setup(),pos=source.indexOf('person')+2
  const tr=m.state.update({changes:{from:pos,to:pos+2},userEvent:'input.type'})
  assert.deepEqual(ranges(tr.state),ranges(m.state).map(r=>({from:r.from-2,to:r.to-2})))
})
test('rewriting the chunk opener still removes its invalid fold',()=>{
  const m=setup(),line=m.state.doc.line(8)
  const tr=m.state.update({changes:{from:line.from,to:line.to,insert:'Ordinary words'},userEvent:'input.type'})
  assert.deepEqual(ranges(tr.state),[])
})
test('a remote new chunk still folds alongside the existing chunk',()=>{
  const m=setup()
  // No userEvent: this is the established source-room arrival path.
  const tr=m.state.update({changes:{from:m.state.doc.length,insert:'\n```{r}\nhist(x)\n```\n'}})
  assert.equal(ranges(tr.state).length,2)
})
