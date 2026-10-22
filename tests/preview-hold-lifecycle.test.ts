import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Exercise the real hook and observer; only transport/render boundaries are replaced.
const noop = '() => () => {}'
const modules: Record<string, string> = {
  tldraw: 'export const createShapeId = () => "shape:test"',
  '../useYjsSync': `export const onProjectPartsChangedSignal=${noop}, onForwardSync=${noop}, onScreenshotRequest=${noop}, onScreenshotBounds=${noop}; export const isSignalConnected=()=>true, readSignal=()=>null, writeSignal=()=>{throw new Error("hold must not write a shared signal")}`,
  '../synctexLookup': 'export const loadLookup=async()=>null, clearLookupCache=()=>{}',
  '../sourceMap': 'export const clear=()=>{}, load=()=>{}',
  '../editorSetup': 'export const reloadPages=(...args)=>globalThis.__previewHookTest.reloadPages(...args)',
  '../deckReloadTelemetry': 'export const deckReloadNowMs=()=>1, deckReloadWallMs=()=>1, emitDeckReloadTelemetry=()=>{}',
  '../stores': 'export const getPageRenderHash=()=>null, getSvgText=()=>undefined',
  '../fleet/fleet-data.mjs': 'export const getDeviceId=()=>"test",getHumanId=()=>"test",whenDeviceReady=async()=>{}',
  '../wm/annotation-viewer-surface': 'export const dispatchManagedAnnotationViewerHide=()=>{},dispatchManagedAnnotationViewerRequest=()=>{}',
  '../../shared/document-formats.mjs': 'export const HTML_PAGE_FORMATS=new Set(["html"])',
}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/src/hooks/useYjsSignals.ts') && modules[specifier]) {
    return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true }
  }
  return next(specifier, context)
} })

test('an old in-flight reload cannot release the new project hold; unmount drops pending updates', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useYjsSignals } = await import('../src/hooks/useYjsSignals')
  const calls: Array<{ before: () => boolean | void; request: (id: string, url: string, sourceUrl: string) => void; resolve: (value: { failedPages: number[] }) => void }> = []
  Object.assign(globalThis, { __previewHookTest: { reloadPages: (...args: unknown[]) => new Promise(resolve => calls.push({ before: args[4] as () => boolean | void, request: args[5] as (id: string, url: string, sourceUrl: string) => void, resolve })) } })
  function project(name: string) {
    let hash = `${name}-A`
    const listeners = new Set<() => void>()
    const records = [{ id: `shape:${name}-deck`, type: 'html-page', props: { url: `/${name}.html?_tldaReload=1` } }]
    const editor = { store: {
      get: () => ({ props: { commitHash: hash } }), allRecords: () => records,
      listen: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    } }
    return { editor, document: { name, format: 'slides', pages: [{ shapeId: `shape:${name}-deck` }] },
      receive(next: string) { hash = next; for (const fn of listeners) fn() }, listeners }
  }
  let controls: ReturnType<typeof useYjsSignals>
  function Harness({ item }: { item: ReturnType<typeof project> }) {
    const editorRef = React.useRef(item.editor)
    editorRef.current = item.editor
    const proof = React.useRef(null), panels = React.useRef(true)
    const [, setReady] = React.useState(false), [, setSeq] = React.useState(0)
    controls = useYjsSignals({ editorRef: editorRef as never, editorMounted: 1, document: item.document as never,
      proofDataRef: proof, setProofDataReady: setReady, setProofFetchSeq: setSeq, panelsLocalRef: panels })
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  let mounted = true
  t.after(async () => { if (mounted) await React.act(async () => root.unmount()); dom.window.close() })
  const old = project('old'), current = project('current')
  await React.act(async () => root.render(React.createElement(Harness, { item: old })))
  await React.act(async () => controls.togglePreviewUpdates())
  await React.act(async () => old.receive('old-B'))
  assert.equal(controls!.pendingPreviewVersion, 'old-B')
  assert.equal(calls.length, 0)
  const replacedOld = { ...old, document: { ...old.document, pages: [...old.document.pages] } }
  await React.act(async () => root.render(React.createElement(Harness, { item: replacedOld })))
  assert.equal(old.listeners.size, 1, 'same-project document replacement keeps its version observer')
  assert.equal(controls!.pendingPreviewVersion, 'old-B')
  assert.equal(controls!.previewUpdatesPaused, true)
  await React.act(async () => controls.togglePreviewUpdates())
  assert.equal(calls.length, 1)
  await React.act(async () => root.render(React.createElement(Harness, { item: current })))
  assert.equal(controls!.previewUpdatesPaused, false)
  assert.equal(controls!.pendingPreviewVersion, null)
  assert.equal(controls!.heldPreviewUrls, null)
  assert.equal(old.listeners.size, 0)
  await React.act(async () => controls.togglePreviewUpdates())
  await React.act(async () => current.receive('current-B'))
  assert.equal(controls!.heldPreviewUrls?.get('shape:current-deck'), '/current.html?_tldaReload=1')
  await React.act(async () => {
    assert.equal(calls[0].before(), false, 'disposed project must cancel before iframe replacement')
    calls[0].resolve({ failedPages: [] })
  })
  assert.equal(controls!.previewUpdatesPaused, true)
  assert.equal(controls!.pendingPreviewVersion, 'current-B')
  assert.ok(controls!.heldPreviewUrls)
  await React.act(async () => controls.togglePreviewUpdates())
  assert.equal(calls.length, 2)
  await React.act(async () => {
    assert.equal(calls[1].before(), true)
    calls[1].request('shape:current-deck', '/current.html?_tldaReload=2', '/current.html?_tldaReload=1')
    calls[1].resolve({ failedPages: [] })
  })
  assert.equal(controls!.previewUrls.get('shape:current-deck')?.url, '/current.html?_tldaReload=2')
  assert.equal(current.editor.store.allRecords()[0].props.url, '/current.html?_tldaReload=1', 'reload URLs never reach the shared store')
  await React.act(async () => controls.togglePreviewUpdates())
  assert.equal(controls!.heldPreviewUrls?.get('shape:current-deck'), '/current.html?_tldaReload=2', 'pause captures the locally rendered URL')
  await React.act(async () => root.unmount())
  mounted = false
  assert.equal(current.listeners.size, 0)
  current.receive('current-C')
  assert.equal(calls.length, 2, 'unmounted held updates must not start a replacement')
})
