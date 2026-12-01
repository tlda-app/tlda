import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import type { Extension, StateField } from '@codemirror/state'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
  if (url.endsWith('/src/SlidePicture.tsx')) return { format: 'module', shortCircuit: true,
    source: `import {createElement} from 'react'; export const SlidePicture = ({slideId,onClick}) => createElement('button', {'data-picture':slideId,onClick},slideId)` }
  return next(url, context)
} })
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true })
// JSDOM does not lay out text; these checks cover the actual fold/decorations
// and source transactions, while browser acceptance covers geometry.
dom.window.Range.prototype.getClientRects = () => [] as unknown as DOMRectList
dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect()
Object.assign(globalThis, { window: dom.window, Window: dom.window.Window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
const {EditorState, EditorSelection, Compartment} = await import('@codemirror/state')
const {EditorView} = await import('@codemirror/view')
const {history, undo, redo} = await import('@codemirror/commands')
const {markdown} = await import('@codemirror/lang-markdown')
const {codeFolding, foldEffect, unfoldEffect} = await import('@codemirror/language')
const {outlineReading} = await import('../src/shapes/source-editor-reading')
const {quartoLockExtension} = await import('../src/shapes/source-editor-lock')
const {foldToDepth, quartoCodeFolding, structuralFolds} = await import('../src/shapes/source-editor-fold')
const readingField = (extension: Extension) => (extension as readonly Extension[])[0] as StateField<{ source: object; stale: boolean }>

const scaffoldDeck = ['---', 'title: Deck metadata', '---', '# Section', '## Slide',
  '<!-- author-only comment -->', '::: {.hidden}', '```{r}', '#| include: false', 'hidden_setup()', '```', ':::',
  '- Main beat', '  - Child beat', '    - Grandchild beat',
  '```{r}', '#| label: visible-plot', 'plot(1)', '```',
  '::: {.notes}', '- Speaker **note**', ':::', '## Second', '- Second beat'].join('\n')

test('Outline shows parser content, not front matter, comments or hidden setup, at each depth', () => {
  const view = new EditorView({parent:document.body,state:EditorState.create({doc:scaffoldDeck,
    selection:{anchor:scaffoldDeck.indexOf('# Section')}, extensions:[markdown(),quartoCodeFolding(),structuralFolds,
      outlineReading({project:'deck',file:'deck.qmd',pictures:false,notes:false,macros:{},jump:()=>{}})]})})
  try {
    for(const depth of [1,2,3,4] as const) {
      foldToDepth(view,depth,{separateNotes:true,showNotes:false})
      const text=view.contentDOM.textContent||''
      assert.doesNotMatch(text,/Deck metadata|author-only|hidden_setup|include: false|\.hidden|Speaker|\.notes/)
      assert.equal(view.state.doc.toString(),scaffoldDeck)
      if(depth>=3) assert.match(text,/Main beat/)
      if(depth===2) assert.doesNotMatch(text,/Main beat/)
      if(depth===3) assert.doesNotMatch(text,/Child beat|Grandchild beat/)
      if(depth===4) assert.match(text,/Child beat.*Grandchild beat/)
    }
  } finally {view.destroy()}
})

test('omitted source stays in Raw, while caret navigation skips the omitted scaffolding', () => {
  const presentation=new Compartment()
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:scaffoldDeck,
    selection:{anchor:scaffoldDeck.indexOf('## Slide')},extensions:[markdown(),history(),EditorState.allowMultipleSelections.of(true),
      presentation.of(outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}}))]})})
  try {
    view.dispatch({selection:{anchor:scaffoldDeck.indexOf('hidden_setup')}})
    assert.equal(view.state.selection.main.head,scaffoldDeck.indexOf('- Main beat'))
    assert.equal(view.state.doc.toString(),scaffoldDeck)
    const selection=EditorSelection.create([
      EditorSelection.cursor(scaffoldDeck.indexOf('hidden_setup')),
      EditorSelection.cursor(scaffoldDeck.indexOf('- Main beat')),
    ])
    view.dispatch({selection})
    assert.ok(view.state.selection.eq(selection), 'multiple source selections are not collapsed into one caret')
    view.dispatch({effects:presentation.reconfigure([])})
    assert.match(view.contentDOM.textContent||'',/hidden_setup/)
    assert.equal(view.state.doc.toString(),scaffoldDeck)
  } finally {view.destroy()}
})

test('Notes exposes the parser note blocks; a visible R figure remains represented and editable', () => {
  const view = new EditorView({parent:document.body,state:EditorState.create({doc:scaffoldDeck,
    selection:{anchor:scaffoldDeck.indexOf('# Section')}, extensions:[markdown(),quartoCodeFolding(),structuralFolds,
      outlineReading({project:'deck',file:'deck.qmd',pictures:false,notes:true,macros:{},jump:()=>{}})]})})
  try {
    foldToDepth(view,2,{separateNotes:true,showNotes:true})
    assert.match(view.contentDOM.textContent||'',/Speaker note/)
    assert.doesNotMatch(view.contentDOM.textContent||'',/hidden_setup|\.notes/)
    foldToDepth(view,3,{separateNotes:true,showNotes:true})
    assert.match(view.contentDOM.textContent||'',/visible-plot/)
    assert.doesNotMatch(view.contentDOM.textContent||'',/plot\(1\)/)
    assert.equal(view.state.doc.toString(),scaffoldDeck)
  } finally {view.destroy()}
})

test('slide depth hides section introduction beats and preserves visible section notes through edits', () => {
  const source='# Section\nIntroductory beat\n::: {.notes}\nSection note\n:::\n## Slide\n- Slide beat\n'
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,
    extensions:[markdown(),quartoCodeFolding(),structuralFolds,
      outlineReading({project:'deck',file:'deck.qmd',pictures:false,notes:true,macros:{},jump:()=>{}})]})})
  try {
    foldToDepth(view,2,{separateNotes:true,showNotes:true})
    assert.doesNotMatch(view.contentDOM.textContent||'',/Introductory beat|Slide beat/)
    assert.match(view.contentDOM.textContent||'',/Section note.*Slide/)
    const end=source.indexOf('Section note')+'Section note'.length
    view.dispatch({changes:{from:end,insert:' edited'},selection:{anchor:end+7},userEvent:'input.type'})
    assert.doesNotMatch(view.contentDOM.textContent||'',/Introductory beat|Slide beat/)
    assert.match(view.contentDOM.textContent||'',/Section note edited/)
    foldToDepth(view,3,{separateNotes:true,showNotes:true})
    assert.match(view.contentDOM.textContent||'',/Introductory beat/)
    assert.match(view.contentDOM.textContent||'',/Slide beat/)
  } finally {view.destroy()}
})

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

test('reading selection exposes every line in a range, and remote insertion remaps rendered headings', async () => {
  const source='# Section\n\n## A {#a}\n\n- One\n\n## B {#b}\n'
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,
    extensions:[markdown(),outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})]})})
  try {
    view.dispatch({selection:{anchor:view.state.doc.line(3).from,head:view.state.doc.line(5).to}})
    assert.equal(view.dom.querySelector('.cm-outline-reading-beat'),null)
    view.dispatch({changes:{from:0,insert:'\n'},selection:{anchor:0}})
    await new Promise(resolve=>setTimeout(resolve,900))
    const text=[...view.dom.querySelectorAll('.cm-outline-reading-slide')].map(e=>e.textContent)
    assert.deepEqual(text,['A','B'])
    assert.equal(view.state.doc.toString(),'\n'+source)
  } finally { view.destroy() }
})

test('an edit on a formatted locked heading lands; a lock never refuses a keystroke', () => {
  const source='# Section\n\n## Protected {#a .locked}\n\n- Do not alter\n'
  const notices:string[]=[]
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,
    extensions:[markdown(),quartoLockExtension({onLockedRefusal:message=>notices.push(message)}),
      outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})]})})
  try {
    view.dom.querySelector('.cm-outline-reading-slide')!.dispatchEvent(new dom.window.MouseEvent('mousedown',{bubbles:true,button:0}))
    const line=view.state.doc.line(3)
    view.dispatch({changes:{from:line.to,insert:' changed'},userEvent:'input.type'})
    assert.equal(view.state.doc.line(3).text,line.text+' changed')
    assert.deepEqual(notices,[])
  } finally { view.destroy() }
})

test('clicking an Outline row places the caret as before and jumps the deck to that row\'s slide; the lock glyph does not jump', () => {
  const source='# Section\n\n## Protected {#a .locked}\n\n- First beat\n\n## Open {#b}\n\n- Second beat\n'
  const jumps:number[]=[]
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,
    extensions:[markdown(),quartoLockExtension({}),
      outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:line=>jumps.push(line)})]})})
  const press=(el:Element)=>el.dispatchEvent(new dom.window.MouseEvent('mousedown',{bubbles:true,button:0}))
  try {
    // JSDOM lays out only the first line block; the section heading's glyph is there.
    const glyph=view.dom.querySelector('.cm-quarto-lock-glyph[title*="Section"]')
    assert.ok(glyph,'the section heading shows its gutter lock glyph')
    press(glyph); glyph.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true,button:0}))
    assert.deepEqual(jumps,[],'the lock glyph keeps its own click and does not jump')
    const slide=[...view.dom.querySelectorAll('.cm-outline-reading-slide')].find(e=>e.textContent?.includes('Open'))!
    press(slide)
    assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number,7)
    assert.deepEqual(jumps,[7])
    const beat=[...view.dom.querySelectorAll('.cm-outline-reading-beat')].find(e=>e.textContent?.includes('First beat'))!
    press(beat)
    assert.equal(view.state.selection.main.head,view.state.doc.line(5).from,'caret goes to the row start as today')
    assert.deepEqual(jumps,[7,3],'a beat jumps to its own slide')
    press([...view.dom.querySelectorAll('.cm-outline-reading-section')][0]!)
    assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number,1)
    assert.deepEqual(jumps,[7,3,1])
    assert.equal(view.state.doc.toString(),source,'clicking rows never rewrites source')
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

test('slide unfold controls survive reading reconfiguration before the folding extension', () => {
  const presentation=new Compartment()
  const options={project:'deck',file:'deck.qmd',pictures:false,notes:false,macros:{},jump:()=>{}}
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:scaffoldDeck,
    selection:{anchor:scaffoldDeck.indexOf('# Section')},extensions:[
      presentation.of(outlineReading(options)),markdown(),quartoCodeFolding(),structuralFolds,
    ]})})
  try {
    for(const notes of [false,true,false]) {
      view.dispatch({effects:presentation.reconfigure(outlineReading({...options,notes}))})
      foldToDepth(view,2,{separateNotes:true,showNotes:notes})
      assert.doesNotMatch(view.contentDOM.textContent||'',/Main beat|hidden_setup/)
      const controls=[...view.contentDOM.querySelectorAll('.cm-foldPlaceholder')]
      const slideEnd=scaffoldDeck.indexOf('## Slide')+'## Slide'.length
      const control=controls.find(el=>view.posAtDOM(el)===slideEnd)
      assert.ok(control,'the slide body must retain its existing unfold control')
      control.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}))
      assert.match(view.contentDOM.textContent||'',/Main beat/)
      assert.doesNotMatch(view.contentDOM.textContent||'',/hidden_setup|Deck metadata/)
      assert.equal(view.state.doc.toString(),scaffoldDeck)
    }
  } finally {view.destroy()}
})

test('typing in a selected row never parses; leaving it re-reads after the pause, keeping hidden boundaries and history', async () => {
  const source='# Section\n## Slide\n- Ordinary beat\n<!-- hidden -->\n::: {.notes}\n- `reference`: Speaker words\n:::\n## Next\n- Last\n'
  for (const target of ['## Slide', '- Ordinary beat', '- `reference`: Speaker words']) {
    const extension=outlineReading({project:'deck',file:'deck.qmd',pictures:false,notes:true,macros:{},jump:()=>{}})
    const field=readingField(extension)
    const at=source.indexOf(target)+target.length
    const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,selection:{anchor:at},extensions:[markdown(),history(),extension]})})
    try {
      const parsed=view.state.field(field).source
      for (let n=0;n<40;n++) {
        const end=view.state.selection.main.head
        view.dispatch({changes:{from:end,insert:'x'},selection:{anchor:end+1},userEvent:'input.type'})
        assert.equal(view.state.field(field).source,parsed,'ordinary typing must not reparse the deck')
      }
      assert.doesNotMatch(view.contentDOM.textContent||'',/hidden|\.notes/)
      assert.match(view.contentDOM.textContent||'',/xxxxxxxx/)
      view.dispatch({selection:{anchor:0}})
      assert.equal(view.state.field(field).source,parsed,'leaving the row parses nothing inside the transaction')
      await new Promise(resolve=>setTimeout(resolve,900))
      assert.notEqual(view.state.field(field).source,parsed,'the pause re-reads the source')
      assert.match(view.contentDOM.textContent||'',/xxxxxxxx/,'leaving renders the current row, not the old parsed text')
      assert.equal(undo(view),true)
      assert.equal(view.state.doc.toString(),source)
      assert.equal(redo(view),true)
      assert.match(view.state.doc.toString(),/xxxxxxxx/)
    } finally {view.destroy()}
  }
})

test('structural edits, other-row updates and selection ranges mark the reading stale and parse nothing in the transaction', () => {
  for (const insert of ['\n', '#', ':::', '<!--', '-->', '---', '```', '~~~', '$$', '\\newcommand', '\\DeclareMathOperator']) {
    const source='# Section\n## Slide\n- Ordinary beat\n## Next\n'
    const extension=outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})
    const field=readingField(extension)
    let state=EditorState.create({doc:source,selection:{anchor:source.indexOf('beat')+4},extensions:[extension]})
    const parsed=state.field(field).source
    state=state.update({changes:{from:state.selection.main.head,insert:'x'}}).state
    state=state.update({changes:{from:state.selection.main.head,insert}}).state
    assert.equal(state.field(field).source,parsed,insert)
    assert.equal(state.field(field).stale,true,insert)
  }
  const source='# Section\n## Slide\n- Ordinary beat\n## Next\n'
  const extension=outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})
  const field=readingField(extension)
  let state=EditorState.create({doc:source,selection:{anchor:source.indexOf('beat')+4},extensions:[extension]})
  const parsed=state.field(field).source
  state=state.update({changes:{from:source.indexOf('Slide')+5,insert:'Remote'}}).state
  state=state.update({selection:{anchor:0,head:state.doc.length}}).state
  assert.equal(state.field(field).source,parsed)
  assert.equal(state.field(field).stale,true)
})

test('Outline mode: a keystroke never parses the deck; the reading follows once typing pauses', async () => {
  // Skip, 2026-11-30: "it locks up all the time doing stuff synchronously so
  // you fight it trying to type". The whole-deck parse and re-render run after
  // the key, so the slide a keystroke creates is drawn after the pause.
  const source='# Section\n\n## A {#a}\n\n- One\n'
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,
    extensions:[markdown(),outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})]})})
  const slides=()=>[...view.dom.querySelectorAll('.cm-outline-reading-slide')].map(e=>e.textContent)
  try {
    assert.deepEqual(slides(),['A'])
    const end=view.state.doc.length
    view.dispatch({changes:{from:end,insert:'\n## Typed {#t}\n'},selection:{anchor:end+15},userEvent:'input'})
    assert.deepEqual(slides(),['A'],'the keystroke draws nothing new: no parse ran inside it')
    await new Promise(resolve=>setTimeout(resolve,300))
    assert.deepEqual(slides(),['A'],'a short gap between keys is not a pause: nothing is read yet')
    await new Promise(resolve=>setTimeout(resolve,600))
    assert.deepEqual(slides(),['A','Typed'],'after the pause the new slide is read from the source')
    assert.equal(view.state.doc.toString(),source+'\n## Typed {#t}\n')
  } finally { view.destroy() }
})

test('Outline mode redraws only what an edit touched, and the result is what a full build draws', async () => {
  const source=['---','title: Deck','---','# Section A','## Slide one {#one}','- First beat','- Second beat','','```{r}','#| include: false','x <- 1','```','## Slide two {#two}','- Third beat','# Section B','## Slide three {#three}','- Fourth beat','  - Child beat',''].join('\n')
  const extension=outlineReading({project:'deck',file:'deck.qmd',pictures:false,macros:{},jump:()=>{}})
  const field=readingField(extension) as unknown as StateField<{ decorations: import('@codemirror/view').DecorationSet }>
  const view=new EditorView({parent:document.body,state:EditorState.create({doc:source,selection:{anchor:0},extensions:[markdown(),extension]})})
  const list=(state: EditorState)=>{
    const out:string[]=[]
    state.field(field).decorations.between(0,state.doc.length,(from,to,deco)=>{
      const w=(deco.spec as {widget?:{html?:string,kind?:string,slideOffset?:number}}).widget
      out.push(`${from}-${to}:${w?.kind ?? 'gap'}:${w?.slideOffset ?? ''}:${w?.html ?? ''}`)
    })
    return out
  }
  const full=()=>list(EditorState.create({doc:view.state.doc,selection:view.state.selection,extensions:[markdown(),extension]}))
  const settle=()=>new Promise(resolve=>setTimeout(resolve,900))
  const at=(text:string)=>view.state.doc.toString().indexOf(text)
  try {
    const steps:Array<()=>void>=[
      // A beat at the top of a slide renumbers the slide's later beats from its heading.
      ()=>view.dispatch({changes:{from:at('- First beat'),insert:'- Zeroth beat\n'},userEvent:'input'}),
      ()=>view.dispatch({changes:{from:at('- Second beat')+'- Second beat'.length,insert:'\n- Inserted beat'},userEvent:'input'}),
      ()=>view.dispatch({changes:{from:at('## Slide two'),insert:'## New slide {#new}\n- New beat\n'},userEvent:'input'}),
      ()=>view.dispatch({changes:{from:at('- Third beat'),to:at('- Third beat')+'- Third beat\n'.length},userEvent:'delete'}),
      ()=>view.dispatch({changes:{from:at('First beat')+5,insert:' edited'},userEvent:'input.type'}),
      ()=>view.dispatch({changes:{from:at('# Section B'),insert:'# Section Z\n## Slide z {#z}\n- Zed beat\n'},userEvent:'input'}),
    ]
    for (const [i,step] of steps.entries()) {
      step()
      view.dispatch({selection:{anchor:0}})
      await settle()
      assert.deepEqual(list(view.state),full(),`after edit ${i+1}`)
    }
    // Moving the caret between rows redraws those rows only, and still matches a full build.
    for (const text of ['- Fourth beat','## Slide one','- Zed beat']) {
      view.dispatch({selection:{anchor:at(text)+3}})
      assert.deepEqual(list(view.state),full(),`caret on ${text}`)
    }
  } finally { view.destroy() }
})

test.after(()=>dom.window.close())
