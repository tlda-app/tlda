// A sticky collapsed while it is being edited. Skip on conditioning-nov12,
// 2026-11-17: "i couldnt cick off it and then it's now just a frame". The
// collapse dot sits over the note's first line, so a press meant for the text
// collapsed the note; the editor stayed editing a shape that can no longer be
// edited, and the canvas went on drawing the note's full rectangle around a
// 10px dot.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

registerHooks({
  load(url, context, next) {
    if (/\.css(\?raw)?$/.test(url)) return { format: 'module', shortCircuit: true, source: 'export default ""' }
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html>', { url: 'https://tlda.test/' })
Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test', pages: 'store', basePath: '/', licenseKey: '',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
  },
})
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, location: dom.window.location, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0), cancelAnimationFrame: (h: number) => clearTimeout(h) })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

// The canvas draws each shape's indicator from getIndicatorPath. jsdom has no
// Path2D, so this one records what is drawn.
class RecordingPath2D {
  ops: string[] = []
  rect(x: number, y: number, w: number, h: number) { this.ops.push(`rect ${x} ${y} ${w} ${h}`) }
  arc(x: number, y: number, r: number) { this.ops.push(`arc ${x} ${y} ${r}`) }
}
Object.assign(globalThis, { Path2D: RecordingPath2D })

const { MathNoteShapeUtil } = await import('../src/shapes/MathNoteShape.tsx')

test('a collapsed note is drawn as its dot, not its old rectangle', () => {
  const util = new (MathNoteShapeUtil as any)({} as any)
  const note = (collapsed: boolean) => ({ props: { w: 200, h: 200, collapsed } })
  assert.deepEqual((util.getIndicatorPath(note(true)) as RecordingPath2D).ops, ['arc 5 5 5'], 'collapsed: the 10px dot')
  assert.deepEqual((util.getIndicatorPath(note(false)) as RecordingPath2D).ops, ['rect 0 0 200 200'], 'open: the note')
})

test('collapsing a note that is being edited ends the editing first', () => {
  // The dot's handler, as written in the component.
  const source = readFileSync(new URL('../src/shapes/MathNoteShape.tsx', import.meta.url), 'utf8')
  const dot = source.slice(source.indexOf('{/* Collapse in-place'), source.indexOf('title="Collapse in place"'))
  assert.ok(dot.includes('props: { collapsed: true }'), 'the collapse dot is found')
  const endsEditing = dot.indexOf("if (isEditing) editor.setCurrentTool('select.idle')")
  assert.ok(endsEditing >= 0, 'the dot ends editing when the note is being edited')
  assert.ok(endsEditing < dot.indexOf('props: { collapsed: true }'), 'before it collapses the note')
})

test('the collapse dot sits outside the note, clear of its first line', () => {
  const source = readFileSync(new URL('../src/shapes/MathNoteShape.tsx', import.meta.url), 'utf8')
  const dot = source.slice(source.indexOf('{/* Collapse in-place'), source.indexOf('title="Collapse in place"'))
  const top = Number(dot.match(/\btop: (-?\d+)/)?.[1])
  const left = Number(dot.match(/\bleft: (-?\d+)/)?.[1])
  const size = Number(dot.match(/\bwidth: (\d+)/)?.[1])
  assert.ok(Number.isFinite(top) && Number.isFinite(left) && size > 0, `the dot's place is found: ${top}, ${left}, ${size}`)
  assert.ok(top + size <= 0 && left + size <= 0, `the whole dot is above and left of the note's box: top ${top}, left ${left}, size ${size}`)
})
