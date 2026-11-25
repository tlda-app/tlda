import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { Editor, TLShapeId } from 'tldraw'
import { verifyHistoryPage } from '../src/historyPageProof.ts'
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
