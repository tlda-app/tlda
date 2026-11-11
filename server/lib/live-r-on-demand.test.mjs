import assert from 'node:assert/strict'
import test from 'node:test'
import { LIVE_R_PROCESS, deferLiveRUntilRun } from './live-r-on-demand.mjs'
import { injectSlidesBridge } from './html-injector.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'

const originalProcess = `  const process = async (context, inputs) => {
    const webR = await ensureWebR();
    const evaluator = new WebREvaluator(webR, context)
    await evaluator.process(inputs);
    return evaluator.container;
  }`
const prelude = `webROjs = {\n  const ensureWebR = () => {};\n${originalProcess}\n  return { process };\n}`
const data = { contents: [{cellName:'webr-prelude',source:prelude}, {cellName:'another-cell',source:'untouched = "π"'}] }
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64')
const block = attr => `<script type="webr-8-contents">${encoded({code:'1+1',attr})}</script>`
const baseHtml = `<html><head></head><body class="reveal"><h1>Unchanged deck</h1><script type="ojs-module-contents">${encoded(data)}</script></body></html>`
const html = baseHtml.replace('</body>',block({edit:true,autorun:true})+'</body>')
const decode = value => JSON.parse(Buffer.from(value.match(/type="ojs-module-contents">\s*([^<]+)/)[1].trim(),'base64').toString())

test('only the recognized shared-R prelude changes; publication and ordinary HTML stay unchanged', () => {
  const changed = deferLiveRUntilRun(html)
  const contents = decode(changed).contents
  assert.match(contents[0].source,/tlda-live-r-on-demand/)
  assert.deepEqual(contents[1],data.contents[1])
  assert.ok(changed.includes('<h1>Unchanged deck</h1>'))
  assert.equal(deferLiveRUntilRun(changed),changed)
  assert.equal(deferLiveRUntilRun('<p>No live R</p>'),'<p>No live R</p>')
  assert.match(decode(injectSlidesBridge(baseHtml)).contents[0].source,/new Set\(\[\]\)/)
  assert.equal(decode(injectSlidesBridge(baseHtml,{deferLiveR:false})).contents[0].source,prelude)
  assert.equal(decode(injectSlidesBridge(html,{publication:true})).contents[0].source,prelude)
  assert.match(decode(injectSlidesBridge(html)).contents[0].source,/tlda-live-r-on-demand/)
  assert.equal(decode(injectSlidesBridge(html,{deferLiveR:false})).contents[0].source,prelude)
  assert.equal(decode(injectSlidesBridge(html,{publication:true,deferLiveR:true})).contents[0].source,prelude)
  assert.deepEqual(validateServerConfigTopLevel({deferLiveRProjects:['example-deck']}).deferLiveRProjects,['example-deck'])
  assert.throws(()=>validateServerConfigTopLevel({deferLiveRProjects:true}),/array/)
})

function harness(source) {
  const listeners = new Map(), calls = [], runtime = { values: [] }
  let bootCount=0,finished=0
  const document={createElement:tag=>({tag}),addEventListener:(type,fn)=>listeners.set(type,fn),removeEventListener:(type)=>listeners.delete(type)}
  const indicatorContainer={classList:{add(){},remove(){}}}
  class WebREvaluator {
    constructor(r,context){ assert.equal(r,runtime); this.context=context; this.container={context} }
    async process(inputs){calls.push({code:this.context.code,inputs});runtime.values.push(inputs.value ?? this.context.code);if(inputs.wait) await inputs.wait}
  }
  const process = new Function('document','indicatorContainer','ensureWebR','WebREvaluator',source.replace('TLDA_RUN_CELL_IDS','["webr-8-contents"]')+'\nreturn process;')(
    document,indicatorContainer,async()=>{bootCount++;return runtime},WebREvaluator)
  const first={code:'setup-one',options:{}},second={code:'setup-two',options:{}}
  const visible={code:'before-edit',options:{id:'webr-8-contents'},indicator:{finished(){finished++}}}
  return {process,first,second,visible,calls,runtime,get bootCount(){return bootCount},get finished(){return finished},
    commit(context,commit=true){listeners.get('input')?.({target:{value:context},detail:{commit}})}}
}

test('startup and typing do not boot R; first Run preserves setup and every evaluation input',async()=>{
  const h=harness(LIVE_R_PROCESS)
  const jobs=[h.process(h.first,{}),h.process(h.second,{}),h.process(h.visible,{})]
  await Promise.resolve()
  assert.equal(h.bootCount,0)
  assert.equal(h.finished,1)
  h.commit(h.visible,false)
  h.commit({code:'not-an-R-cell'})
  await Promise.resolve()
  assert.equal(h.bootCount,0)
  h.commit(h.visible)
  h.visible.code='edited-first-run'
  const clicked=h.process(h.visible,{value:21})
  assert.equal(clicked,jobs[2])
  await Promise.all([...jobs,clicked])
  assert.deepEqual(h.calls.map(x=>x.code),['setup-one','setup-two','edited-first-run'])
  assert.equal(h.calls[2].inputs.value,21)
  h.visible.code='later-slide'
  let release
  const wait=new Promise(r=>{release=r})
  const old=h.process(h.visible,{value:41,wait})
  await Promise.resolve()
  const latest=h.process(h.visible,{value:42})
  await latest
  release();await old
  assert.deepEqual(h.runtime.values,['setup-one','setup-two',21,41,42])
})

test('a manual Run before its process registration opens the same boot gate',async()=>{
  const h=harness(LIVE_R_PROCESS)
  h.commit(h.visible)
  await h.process(h.visible,{value:7})
  assert.equal(h.calls[0].inputs.value,7)
})

test('console Run releases retained setup and reuses the deck runtime',async()=>{
  const h=harness(LIVE_R_PROCESS)
  let release
  const wait=new Promise(resolve=>{release=resolve})
  const jobs=[h.process(h.first,{wait}),h.process(h.second,{})]
  await Promise.resolve()
  assert.equal(h.bootCount,0,'opening a deck still does not boot R')
  let ready=false
  const consoleSession=h.process.startConsole().then(runtime=>{ready=true;return runtime})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(ready,false,'console waits for retained setup to finish')
  assert.deepEqual(h.calls.map(call=>call.code),['setup-one','setup-two'])
  release()
  await Promise.all(jobs)
  assert.equal(await consoleSession,h.runtime,'console receives the same runtime as the cells')
  await h.process(h.visible,{value:9})
  assert.equal(h.calls.at(-1).inputs.value,9,'ordinary Run remains usable after console Run')
})

test('counterfactual: the original prelude starts R during startup with no Run event',async()=>{
  const h=harness(originalProcess)
  await Promise.all([h.process(h.first,{}),h.process(h.visible,{})])
  assert.equal(h.bootCount,2)
  assert.deepEqual(h.calls.map(x=>x.code),['setup-one','before-edit'])
})
