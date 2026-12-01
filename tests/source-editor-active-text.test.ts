import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { EditorState } from '@codemirror/state'
import { conflictMarkersAfterChanges } from '../src/shapes/source-editor-conflict-markers'

const component=readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx',import.meta.url),'utf8')
const start=component.indexOf('EditorView.updateListener.of((update) => {',component.indexOf('let currentHasConflictMarkers'))
const end=component.indexOf('keymap.of([...defaultKeymap',start)
assert.ok(start>=0&&end>start)
const listenerCode=ts.transpileModule(component.slice(start,end).trim().replace(/,$/,''),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
function listener(face='outline',held=false,remote=false) {
  const preview:string[]=[],conflict:string[]=[],writes:string[]=[]
  const fullSourceRef={current:''},savedTextRef={current:'original'}
  const env={EditorView:{updateListener:{of:(fn:unknown)=>fn}},motionRef:{current:'follow'},
    qmdFaceRef:{current:face},fullSourceRef,setPreviewSourceText:(s:string)=>preview.push(s),
    conflictFilesRef:{current:held?['deck.qmd']:[]},normalizeFile:(s:string)=>s,file:'deck.qmd',
    setConflictDocText:(s:string)=>conflict.push(s),conflictMarkersAfterChanges,setSourceHasConflictMarkers:()=>{},
    sourceRoomRemoteUpdateRef:{current:remote},savedTextRef,setStatus:()=>{},setStatusText:()=>{},
    trackedAnchorStatusText:()=>'',sourceWindowRef:{current:{}},writeTimerRef:{current:null},
    queueWrite:()=>writes.push(fullSourceRef.current),
    // The editor's place for the rest of the app is read after keys pause; inert here.
    afterInput:{timer:null,lines:false,laser:false,outline:false},AFTER_INPUT_MS:0,AFTER_INPUT_IDLE_TIMEOUT_MS:0,
    noteEditorLines:()=>{},updateCursorLaserFromView:()=>{},setOutlineSelection:()=>{},selectionOutlineSpan:()=>null,
    setOutlineExtractError:()=>{},fileRef:{current:'deck.qmd'},voiceApplyingRef:{current:false},voiceSessionRef:{current:null},
    notifyAccumulatorCursorMoved:()=>{}}
  const run=new Function('env',`const {${Object.keys(env).join(',')}}=env; let currentHasConflictMarkers=false; return ${listenerCode}`)(env)
  return{run,preview,conflict,writes,fullSourceRef,savedTextRef}
}
test('40 Outline changes update source and checkpoint scheduling without updating inactive Preview/conflict text',()=>{
  const m=listener();let state=EditorState.create({doc:'ordinary bullet words'})
  for(let i=0;i<40;i++){
    const tr=state.update({changes:{from:10,insert:'x'}});state=tr.state
    m.run({docChanged:true,state,changes:tr.changes,selectionSet:false,viewportChanged:false})
  }
  assert.equal(m.preview.length,0);assert.equal(m.conflict.length,0);assert.equal(m.writes.length,40)
  assert.equal(m.fullSourceRef.current,state.doc.toString())
})
test('remote text refreshes active Preview and the saved baseline without scheduling a save',()=>{
  const m=listener('preview',false,true),tr=EditorState.create({doc:'original'}).update({changes:{from:0,insert:'incoming '}})
  m.run({docChanged:true,state:tr.state,changes:tr.changes})
  assert.deepEqual(m.preview,['incoming original']);assert.equal(m.savedTextRef.current,'incoming original');assert.equal(m.writes.length,0)
})
test('an active held conflict still follows edits and prevents ordinary checkpoint scheduling',()=>{
  const m=listener('outline',true),tr=EditorState.create({doc:'original'}).update({changes:{from:0,insert:'resolved '}})
  m.run({docChanged:true,state:tr.state,changes:tr.changes})
  assert.deepEqual(m.conflict,['resolved original']);assert.equal(m.writes.length,0)
})
