import test from 'node:test'
import assert from 'node:assert/strict'
import { attachPaperLeanSourceClick, collapsePaperLeanLinks, jumpToPaperLeanEntry } from '../src/paperLeanJump.ts'
import { getPaperLeanReturn, hasActivePaperLean, isPaperLeanVisible, registerPaperLeanEditor, returnPaperLeanBack, setPaperLeanReturn, setPaperLeanVisible, togglePaperLeanVisible } from '../src/paperLeanVisibility.ts'
import { htmlIframeElements, noteHtmlIframeLoaded } from '../src/htmlIframeRegistry.ts'
import type { ReadingEntry } from '../src/leanReading.ts'
import type { SvgPage } from '../src/loaders/types.ts'

const entry = (overrides: Partial<ReadingEntry> = {}): ReadingEntry => ({
  path: 'checks/Hypotheses.lean',
  sha256: '0'.repeat(64),
  file: 'estimator.tex',
  paperSha256: '1'.repeat(64),
  label: 'cor:two-way',
  part: '',
  startLine: 1,
  endLine: 10,
  paperLine: 190,
  y: 385,
  anchor: 'a',
  status: 'matched',
  ...overrides,
})

test('collapsePaperLeanLinks collapses repeated per-block entries for the same label into one checked link', () => {
  const entries = [
    entry({ path: 'checks/Hypotheses.lean', part: '(e)', startLine: 824, y: -16 }),
    entry({
      path: 'checks/Corollaries.lean', part: '', startLine: 35, y: 385,
      check: { status: 'checked', label: 'cor:two-way', name: 'corollary32', statement: 'True', assumes: [], admitted: false, part: null, error: null, toolchain: null, checkedRevision: null, checkedSha256: null, checkedAt: null, currentSha256: '0'.repeat(64), currentRevision: null },
    }),
    entry({ path: 'checks/Hypotheses.lean', part: '(d)', startLine: 839, y: 614 }),
    entry({ path: 'checks/Objects.lean', label: 'eq:twfe_exm', part: '', startLine: 10, y: 120 }),
  ]
  const points = [{ x: 700, y: -16 }, { x: 720, y: 385 }, { x: 740, y: 614 }, { x: 710, y: 120 }]
  const collapsed = collapsePaperLeanLinks(entries, points)
  assert.equal(collapsed.length, 2)
  assert.equal(collapsed[0].label, 'eq:twfe_exm')
  assert.equal(collapsed[1].label, 'cor:two-way')
  assert.equal(collapsed[1].count, 3)
  assert.equal(collapsed[1].checkStatus, 'checked')
  assert.equal(collapsed[1].entry.path, 'checks/Corollaries.lean')
  assert.deepEqual(collapsed[1].point, { x: 720, y: 385 })
})

test('jumpToPaperLeanEntry pans to an unloaded proof section, then locates and unfolds the exact entry', async () => {
  const centered: Array<{ x: number; y: number }> = []
  const shapes = new Map<string, any>([
    ['shape:paper-p23', { id: 'shape:paper-p23', type: 'svg-page', x: 0, y: 23480, props: { w: 800, h: 1035 } }],
    ['shape:lean-p23', { id: 'shape:lean-p23', type: 'html-page', x: 848, y: 23480, props: { w: 800, h: 2026, url: '/docs/idio/manuscript-paper-lean/manuscript-p23.html' } }],
  ])
  const details = { tagName: 'DETAILS', open: false, parentElement: null }
  const heading = { style: { backgroundColor: '', transition: '', borderRadius: '' } }
  const anchorEl = {
    id: 'lean-label-cor-two-way',
    dataset: { leanLabel: 'cor:two-way', leanTarget: 'companion' },
    offsetTop: 420,
    offsetParent: null,
    parentElement: details,
    closest: () => heading,
  }
  const editor: any = {
    getCurrentPageShapes: () => [...shapes.values()],
    getShapePageBounds: (id: string) => {
      const s = shapes.get(id)
      return s ? { x: s.x, y: s.y, w: s.props.w, h: s.props.h } : null
    },
    getViewportPageBounds: () => ({ minX: -50, maxX: 900, w: 950, minY: 23200, maxY: 24500 }),
    centerOnPoint: (pt: { x: number; y: number }) => centered.push(pt),
  }
  const origWindow = globalThis.window
  ;(globalThis as any).window = { setTimeout: () => 0 }
  const unregister = registerPaperLeanEditor(editor, 'idio', [{
    shapeId: 'shape:lean-p23',
    paperPage: { target: 'manuscript', page: 23 },
    paperLeanEntries: [{ target: 'companion', label: 'cor:two-way' }],
  }] as SvgPage[])
  try {
    setPaperLeanVisible('idio', false)
    const missing = await jumpToPaperLeanEntry(editor, { target: 'manuscript', label: 'cor:two-way' })
    assert.equal(missing, false, 'equal labels in different targets do not share a destination')
    assert.equal(centered.length, 0)
    const moved = jumpToPaperLeanEntry(editor, {
      target: 'companion',
      label: 'cor:two-way',
      paperShapeId: 'shape:paper-p23' as any,
      paperOffsetY: 385,
    })
    assert.equal(centered.length, 1, 'the unloaded section is brought into view')
    assert.equal(isPaperLeanVisible('idio'), true, 'jumping reveals the same column')
    assert.equal(details.open, false)
    noteHtmlIframeLoaded('shape:lean-p23', {
      src: '/docs/idio/manuscript-paper-lean/manuscript-p23.html',
      contentDocument: { querySelectorAll: () => [anchorEl] },
    } as unknown as HTMLIFrameElement)
    assert.equal(await moved, true)
    assert.equal(details.open, true, 'closed proof <details> unfolded when targeted')
    assert.equal(centered.length, 2, 'camera then frames the measured anchor')
    assert.equal(centered[1].y, 23962.5)
    assert.equal(heading.style.backgroundColor, 'rgba(255, 201, 64, 0.45)')
  } finally {
    htmlIframeElements.delete('shape:lean-p23')
    setPaperLeanVisible('idio', true)
    unregister()
    ;(globalThis as any).window = origWindow
  }
})

test('attachPaperLeanSourceClick opens clicked file:line links and jumps on Uses chips', () => {
  const opened: Array<[string, string, number, boolean | undefined]> = []
  const jumped: Array<[string, number, string, string]> = []
  const listeners = new Map<string, Function>()
  const doc: any = {
    addEventListener: (type: string, fn: Function) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  }
  const detach = attachPaperLeanSourceClick(
    doc,
    'idio',
    (project, file, line, _col, alt) => { opened.push([project, file, line, alt]) },
    (target, page, label, fromLabel) => { jumped.push([target, page, label, fromLabel]) },
  )
  let prevented = false
  listeners.get('click')!({
    button: 0, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    target: { closest: (sel: string) => sel.includes('data-lean-file') ? ({ dataset: { leanFile: 'checks/Corollaries.lean', leanLine: '35' } }) : null },
    preventDefault: () => { prevented = true },
    stopImmediatePropagation: () => {},
  })
  assert.equal(prevented, true)
  assert.deepEqual(opened, [['idio', 'checks/Corollaries.lean', 35, false]])

  prevented = false
  listeners.get('click')!({
    button: 0, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    target: { closest: (sel: string) => sel.includes('data-lean-jump-label') ? ({ dataset: { leanJumpLabel: 'as:dgp', leanJumpTarget: 'manuscript', leanJumpPage: '8', leanFrom: 'Theorem 3.1' } }) : null },
    preventDefault: () => { prevented = true },
    stopImmediatePropagation: () => {},
  })
  assert.equal(prevented, true)
  assert.deepEqual(jumped, [['manuscript', 8, 'as:dgp', 'Theorem 3.1']])
  detach()
  assert.equal(listeners.size, 0)
})

test('Paper ⇄ Lean local visibility toggles per project and returns back after Uses jump', () => {
  const project = 'idio-vis-test'
  const restoredCameras: Array<{ x: number; y: number; z: number }> = []
  const shapes = new Map<string, any>([
    ['shape:paper-p23', { id: 'shape:paper-p23', type: 'svg-page', x: 0, y: 23480, props: { w: 800, h: 1035 } }],
    ['shape:lean-p23', { id: 'shape:lean-p23', type: 'html-page', x: 848, y: 23480, props: { w: 800, h: 2026, url: '/docs/idio/manuscript-paper-lean/manuscript-p23.html' } }],
  ])
  const editor: any = {
    getCurrentPageShapes: () => [...shapes.values()],
    getShapePageBounds: () => ({ x: 0, y: 23480, w: 800, h: 1035 }),
    getViewportPageBounds: () => ({ minX: -50, maxX: 900, minY: 23200, maxY: 24500 }),
    centerOnPoint: () => {},
    setCamera: (cam: { x: number; y: number; z: number }) => restoredCameras.push(cam),
  }
  assert.equal(hasActivePaperLean(project), false)
  const unregister = registerPaperLeanEditor(editor, project)
  assert.equal(hasActivePaperLean(project), true)
  assert.equal(isPaperLeanVisible(project), true)
  assert.equal(togglePaperLeanVisible(project), false)
  assert.equal(isPaperLeanVisible(project), false)

  togglePaperLeanVisible(project)
  assert.equal(isPaperLeanVisible(project), true)

  // Recording a Uses jump return target restores the saved camera and clears the pill.
  setPaperLeanReturn(project, { label: 'Theorem 3.1', camera: { x: 40, y: -17000, z: 0.94 } })
  assert.equal(getPaperLeanReturn(project)?.label, 'Theorem 3.1')
  assert.equal(returnPaperLeanBack(project), true)
  assert.deepEqual(restoredCameras, [{ x: 40, y: -17000, z: 0.94 }])
  assert.equal(getPaperLeanReturn(project), null)

  setPaperLeanVisible(project, true)
  unregister()
  assert.equal(hasActivePaperLean(project), false)
})
