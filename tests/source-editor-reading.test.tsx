import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
  if (url.endsWith('/src/SlidePicture.tsx')) return { format: 'module', shortCircuit: true,
    source: `import {createElement} from 'react'; export const SlidePicture = ({slideId,onClick}) => createElement('button', {'data-picture':slideId,onClick},slideId)` }
  return next(url, context)
} })
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true })
Object.assign(globalThis, { window: dom.window, Window: dom.window.Window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
const {EditorState, Compartment} = await import('@codemirror/state')
const {EditorView} = await import('@codemirror/view')
const {history, undo, redo} = await import('@codemirror/commands')
const {markdown} = await import('@codemirror/lang-markdown')
const {codeFolding, foldEffect, unfoldEffect} = await import('@codemirror/language')
const {outlineReading} = await import('../src/shapes/source-editor-reading')
const {quartoLockExtension} = await import('../src/shapes/source-editor-lock')

test('reading decorations keep the original text editable in the same editor and history', () => {
  const source='# Section\n\n## A **bold** $x$ title {#a}\n\n- An *editable* beat\n\n## B {#b}\n'
  const presentation = new Compartment()
  const view = new EditorView({ parent: document.body, state: EditorState.create({doc:source,
    extensions:[markdown(), history(), presentation.of(outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}}))]}) })
  try {
    assert.ok(view.dom.querySelector('.cm-outline-reading-slide strong'))
    assert.ok(view.dom.querySelector('.cm-outline-reading-slide .katex'))
    const title=view.dom.querySelector('.cm-outline-reading-slide')!
    title.dispatchEvent(new dom.window.MouseEvent('mousedown',{bubbles:true,button:0}))
    assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number,3)
    assert.equal(view.state.doc.toString(),source,'choosing rendered text must not rewrite source')
    const line=view.state.doc.line(3)
    view.dispatch({changes:{from:line.to,insert:' edited'},userEvent:'input.type'})
    assert.equal(view.state.doc.line(3).text,'## A **bold** $x$ title {#a} edited')
    assert.equal(undo(view),true)
    assert.equal(view.state.doc.toString(),source)
    assert.equal(redo(view),true)
    view.dispatch({effects:presentation.reconfigure([])})
    assert.equal(view.dom.querySelector('.cm-outline-reading-text'),null)
    assert.match(view.state.doc.toString(),/ edited/,'Raw exposes the same document')
  } finally { view.destroy() }
})

test('reading selection exposes every line in a range, and remote insertion remaps rendered headings', () => {
  const source='# Section\n\n## A {#a}\n\n- One\n\n## B {#b}\n'
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,
    extensions:[markdown(),outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})]})})
  try {
    view.dispatch({selection:{anchor:view.state.doc.line(3).from,head:view.state.doc.line(5).to}})
    assert.equal(view.dom.querySelector('.cm-outline-reading-beat'),null)
    view.dispatch({changes:{from:0,insert:'\n'},selection:{anchor:0}})
    const text=[...view.dom.querySelectorAll('.cm-outline-reading-slide')].map(e=>e.textContent)
    assert.deepEqual(text,['A','B'])
    assert.equal(view.state.doc.toString(),'\n'+source)
  } finally { view.destroy() }
})

test('formatted locked headings retain the existing transaction refusal', () => {
  const source='# Section\n\n## Protected {#a .locked}\n\n- Do not alter\n'
  const notices:string[]=[]
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,
    extensions:[markdown(),quartoLockExtension({onLockedRefusal:message=>notices.push(message)}),
      outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})]})})
  try {
    view.dom.querySelector('.cm-outline-reading-slide')!.dispatchEvent(new dom.window.MouseEvent('mousedown',{bubbles:true,button:0}))
    const line=view.state.doc.line(3)
    view.dispatch({changes:{from:line.to,insert:' changed'},userEvent:'input.type'})
    assert.equal(view.state.doc.toString(),source)
    assert.match(notices.at(-1)||'',/locked/)
  } finally { view.destroy() }
})

test('multiline reading blocks reveal all original lines when selected for editing', () => {
  const source = '# Section\n\n## Slide\n\nA **bold** paragraph\ncontinued with $x$.\n\n- Parent\n  - Child\n'
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: source,
    extensions: [markdown(), outlineReading({ project: 'deck', file: 'deck.qmd', pictures: false, macros: {}, jump: () => {} })] }) })
  try {
    const paragraph = [...view.dom.querySelectorAll('.cm-outline-reading-beat')].find(e => e.textContent?.includes('continued'))
    assert.ok(paragraph?.querySelector('strong'))
    assert.ok(paragraph?.querySelector('.katex'))
    assert.ok([...view.dom.querySelectorAll('.cm-outline-reading-beat')].some(e => e.textContent?.includes('Child')))
    view.dispatch({ selection: { anchor: view.state.doc.line(6).from } })
    assert.equal(view.dom.querySelector('.cm-outline-reading-beat strong'), null)
    assert.equal(view.state.doc.toString(), source)
    assert.ok(view.dom.textContent?.includes('A **bold** paragraph'))
  } finally { view.destroy() }
})

test('Pictures uses the existing slide component and releases it when the editor returns to Raw', async () => {
  const React=await import('react')
  Object.assign(globalThis,{React})
  const {act}=React
  const presentation=new Compartment(), jumps:number[]=[]
  let view:InstanceType<typeof EditorView>
  await act(async()=>{
    view=new EditorView({parent:document.body,state:EditorState.create({doc:'# Section\n\n## First {#first}\n\n- Text\n',
      extensions:[markdown(),codeFolding(),presentation.of(outlineReading({project:'deck',file:'deck.qmd',pictures:true,macros:{},jump:line=>jumps.push(line)}))]})})
  })
  try {
    const picture=view!.dom.querySelector('[data-picture="first"]')
    assert.ok(picture)
    picture.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}))
    assert.deepEqual(jumps,[3])
    const slideFold = { from: view!.state.doc.line(3).to, to: view!.state.doc.line(5).to }
    await act(async()=>view!.dispatch({effects:foldEffect.of(slideFold)}))
    assert.ok(view!.dom.querySelector('[data-picture="first"]'), 'picture stays beside its collapsed slide')
    const sectionFold = { from: view!.state.doc.line(1).to, to: view!.state.doc.line(5).to }
    await act(async()=>view!.dispatch({effects:foldEffect.of(sectionFold)}))
    assert.equal(view!.dom.querySelector('[data-picture="first"]'), null, 'collapsed sections hide their slide pictures')
    await act(async()=>view!.dispatch({effects:unfoldEffect.of(sectionFold)}))
    assert.ok(view!.dom.querySelector('[data-picture="first"]'), 'opening the section restores the picture')
    await act(async()=>view!.dispatch({effects:presentation.reconfigure([])}))
    assert.equal(view!.dom.querySelector('.cm-outline-reading-picture'),null)
    assert.equal(view!.state.doc.line(3).text,'## First {#first}')
  } finally { await act(async()=>view!.destroy()) }
})

test.after(()=>dom.window.close())
