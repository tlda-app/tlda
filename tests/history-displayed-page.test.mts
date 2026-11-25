import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { Editor, TLShapeId } from 'tldraw'
import { verifyHistoryPage, watchDiffPages, type DiffPagePrompt, type DiffPageResult } from '../src/historyPageProof.ts'
import { clearSvgTextStore, setSvgText } from '../src/stores/svgTextStore.ts'

test('verify the exact displayed bytes on each side and again immediately before publication', async t => {
  t.after(clearSvgTextStore)
  const version = '0123456789abcdef0123456789abcdef01234567'
  const latest = { id:'shape:current' as TLShapeId, type:'svg-page', props:{pageIndex:0} }
  const old = { id:'shape:col-8-shadow-0123456-p1' as TLShapeId, type:'svg-page', props:{pageIndex:0,compareRef:version} }
  const rows=[latest,old]
  const editor={
    getCurrentPageShapes:()=>rows,
    getShape:(id: TLShapeId)=>rows.find(x=>x.id===id),
  } as unknown as Editor
  const pages=[{shapeId:latest.id}]
  setSvgText(latest.id,'first publication bytes')
  setSvgText(old.id,'historical cache bytes')
  const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
  const current={pane:'current' as const,page:1,sha256:digest('first publication bytes')}
  const historical={pane:'historical' as const,page:1,sha256:digest('historical cache bytes')}
  const checkCurrent=await verifyHistoryPage(editor,current,pages,version)
  const checkOld=await verifyHistoryPage(editor,historical,pages,version)
  checkCurrent.check();checkOld.check()
  await assert.rejects(verifyHistoryPage(editor,{...current,sha256:historical.sha256},pages,version),/differs/)
  await assert.rejects(verifyHistoryPage(editor,historical,pages,'fedcba9'),/Cannot verify/)
  rows.push({...old,id:'shape:col-9-shadow-0123456-p1' as TLShapeId})
  await assert.rejects(verifyHistoryPage(editor,historical,pages,version),/Cannot verify/)
  rows.pop()
  setSvgText(latest.id,'changed while another page was being checked')
  assert.throws(checkCurrent.check,/changed during comparison/)
  checkOld.check()
})

test('lazy historical rows acquire no bytes, verify their own panes on mount, and withdraw after eviction or replacement', async t => {
  const { deleteSvgText } = await import('../src/stores/svgTextStore.ts')
  const current = { id: 'shape:page-72' as TLShapeId, type: 'svg-page', props: {pageIndex:71} }
  const version = 'a'.repeat(40)
  const old = { id: 'shape:col-8-shadow-aaaaaaa-p72' as TLShapeId, type:'svg-page', props:{compareRef:version,pageIndex:71} }
  const rows = [current]
  const pages = Array.from({length:96},(_,i) => ({shapeId: `shape:page-${i+1}` as TLShapeId}))
  let changed = () => {}
  const editor = {
    getShape: (id: TLShapeId) => rows.find(row => row.id === id), getCurrentPageShapes: () => rows,
    store: {listen(fn: Function) { changed=()=>fn({changes:{added:{[old.id]:{...old,typeName:'shape'}},removed:{},updated:{}}});return ()=>{} }},
  } as unknown as Editor
  const proof = (pane:'current'|'historical', bytes: string) => ({pane,page:72,sha256:createHash('sha256').update(bytes).digest('hex')})
  const shape = {id:'shape:proof',meta:{diffType:'deletion',diffPage:72}} as Parameters<typeof watchDiffPages>[3][number]['shapes'][number]
  const result = {page:72,proofs:[proof('current','new'),proof('historical','old')],shapes:[shape]}
  let visible:string[]=[], pending:DiffPagePrompt | null=null
  const ready = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<unknown>()
  const stop = watchDiffPages(editor,pages,version,[result],()=>{},(marks,waiting)=>{
    visible = marks.map(s=>s.id); pending=waiting
    if (visible.length) ready.resolve()
  },e=>{visible=[];failed.resolve(e)})
  t.after(()=>{stop();clearSvgTextStore()})
  assert.deepEqual(pending,{action:'verify',pane:'current',page:72})
  assert.deepEqual(visible,[])
  setSvgText(current.id,'new')
  setSvgText(old.id,'old')
  rows.push(old);changed()
  await ready.promise
  assert.deepEqual(visible,[shape.id]);assert.equal(pending,null)
  rows.pop();deleteSvgText(old.id);changed()
  assert.deepEqual(visible,[]);assert.deepEqual(pending,{action:'view',pane:'historical',page:72})
  setSvgText(old.id,'other producer');rows.push(old);changed()
  assert.match(String(await failed.promise),/historical page 72/)
  assert.deepEqual(visible,[])
})

test('shape records with no page witnesses cannot be published', async () => {
  assert.throws(()=>watchDiffPages({} as Editor,[],'a'.repeat(40),[{
    page:9,proofs:[],shapes:[{id:'shape:no-witness'} as never],
  }],()=>{},()=>assert.fail('published'),()=>{}),/Missing display proof for page 9/)
})

test('a highlight must name its own measured pane and page even when another proof has the same page or digest', () => {
  const historical = {pane:'historical' as const,page:25,sha256:'a'.repeat(64)}
  const current = {...historical,pane:'current' as const,page:73}
  for (const meta of [{diffType:'addition',diffPage:25},{diffType:'deletion',diffPage:73},{diffType:'deletion'}]) {
    const result: DiffPageResult = {page:73,proofs:[historical,current],shapes:[
      {id:'shape:unbound',meta} as DiffPageResult['shapes'][number],
    ]}
    assert.throws(()=>watchDiffPages({} as Editor,[],'a'.repeat(40),[result],
      ()=>{},()=>assert.fail('published'),()=>{}),/Missing display-page identity/)
  }
})

test('sequentially visited context pages prove a shifted result, and only its resident target can show a mark', async t => {
  const version = 'c'.repeat(40)
  const pages = Array.from({length:96},(_,i) => ({shapeId:`shape:live-${i+1}` as TLShapeId}))
  const proof = (pane: 'current' | 'historical', page: number) => ({
    pane, page, sha256:createHash('sha256').update(`${pane} ${page}`).digest('hex'),
  })
  const witnesses = [proof('current',72),proof('current',73),proof('historical',24),proof('historical',25)]
  const shape = (diffType: string, diffPage: number) => ({
    id:`shape:${diffType}`,meta:{diffType,diffPage},
  } as DiffPageResult['shapes'][number])
  const add = shape('addition',73), del = shape('deletion',25)
  let live: {id:TLShapeId;type:string;props:{compareRef?:string;pageIndex:number}} | undefined
  let changed = () => {}
  const editor = {
    getShape:(id: TLShapeId)=>live?.id===id ? live : undefined,
    getCurrentPageShapes:()=>live?[live]:[],
    store:{listen(fn:Function) {
      changed=()=>fn({changes:{added:{s:{typeName:'shape',type:'svg-page'}},removed:{},updated:{}}})
      return ()=>{}
    }},
  } as unknown as Editor
  let expected = Promise.withResolvers<void>(), condition = () => false
  let shown:string[] = [], prompt:DiffPagePrompt|null = null
  const failed = Promise.withResolvers<unknown>()
  const stop = watchDiffPages(editor,pages,version,[{page:73,proofs:witnesses,shapes:[add,del]}],
    ()=>{},(shapes,next)=>{
      shown=shapes.map(s=>s.id);prompt=next
      if (condition()) expected.resolve()
    },error=>{ shown=[]; failed.resolve(error) })
  t.after(()=>{stop();clearSvgTextStore()})
  function mount(p: typeof witnesses[number], bytes = `${p.pane} ${p.page}`) {
    const historical=p.pane==='historical'
    live={id:historical?`shape:col-42-shadow-ccccccc-p${p.page}` as TLShapeId:pages[p.page-1].shapeId,
      type:'svg-page',props:{pageIndex:p.page-1,...(historical&&{compareRef:version})}}
    setSvgText(live.id, bytes)
    changed()
  }
  async function visit(index: number, until: () => boolean) {
    expected=Promise.withResolvers<void>();condition=until
    mount(witnesses[index])
    await expected.promise
  }
  // Only one of four rows exists at any point, including the context-only rows.
  await visit(0,()=>prompt?.page===73);assert.deepEqual(shown,[])
  await visit(1,()=>prompt?.page===24);assert.deepEqual(shown,[])
  await visit(2,()=>prompt?.page===25);assert.deepEqual(shown,[])
  await visit(3,()=>shown.includes(del.id));assert.deepEqual(shown,[del.id])
  await visit(1,()=>shown.includes(add.id));assert.deepEqual(shown,[add.id])
  mount(witnesses[0],'different render of a previously checked context page')
  assert.match(String(await failed.promise),/current page 72/)
  assert.deepEqual(shown,[])
})
