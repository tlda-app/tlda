import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

const listeners = new Set<(signal: { type: string; timestamp: number }) => void>()
const fetched: string[] = []
const connected = { project: null as string | null, subscribed: [] as Array<string | null> }
Object.assign(globalThis, { __runtimeHookTest: { listeners, fetched, connected } })
const modules: Record<string, string> = {
  './authToken': 'export const appendToken=url=>url',
  './loaders/documentFormatLoader': 'export const fetchDocumentManifest=async path=>{globalThis.__runtimeHookTest.fetched.push(path);return {view:{kind:"slides"},pages:[]}}',
  './useYjsSync': 'export const isSignalConnected=()=>globalThis.__runtimeHookTest.connected.project!==null,onReloadSignal=fn=>{const t=globalThis.__runtimeHookTest;t.connected.subscribed.push(t.connected.project);t.listeners.add(fn);return()=>t.listeners.delete(fn)}',
}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/src/runtimeErrorProbe.ts') && modules[specifier]) {
    return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true }
  }
  return next(specifier, context)
} })

test('the real hook retains same-project pending work and discards it on project switch or unmount', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://app.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useRuntimeErrorProbe } = await import('../src/runtimeErrorProbe')
  function Harness({ name, paused }: { name: string; paused: boolean }) {
    // Match the production useSignalInit ordering: identity is passive and
    // registered before the runtime-probe hook in SvgDocumentEditor.
    React.useEffect(() => {
      connected.project = name
      return () => { connected.project = null }
    }, [name])
    useRuntimeErrorProbe({ name, basePath: `/docs/${name}/` }, paused)
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  let mounted = true
  const render = async (name: string, paused: boolean) => React.act(async () => root.render(React.createElement(Harness, { name, paused })))
  try {
    await render('old', true)
    assert.deepEqual(connected.subscribed, ['old'], 'subscribe only after project identity is initialized')
    const oldListener = [...listeners][0]
    oldListener({ type: 'full', timestamp: 1 })
    await render('old', true)
    assert.equal(listeners.size, 1)
    assert.deepEqual(fetched, [])
    await render('old', false)
    assert.deepEqual(fetched, ['/docs/old/'])
    await render('old', true)
    oldListener({ type: 'full', timestamp: 2 })
    await render('next', false)
    assert.deepEqual(connected.subscribed, ['old', 'next'], 'never subscribe to the new base under the old identity')
    assert.deepEqual(fetched, ['/docs/old/'], 'switching must dispose old pending work before the unpaused state propagates')
    await React.act(async () => [...listeners][0]({ type: 'full', timestamp: 3 }))
    assert.deepEqual(fetched, ['/docs/old/', '/docs/next/'])
    await render('next', true)
    const nextListener = [...listeners][0]
    nextListener({ type: 'full', timestamp: 4 })
    await React.act(async () => root.unmount())
    mounted = false
    oldListener({ type: 'full', timestamp: 5 })
    nextListener({ type: 'full', timestamp: 5 })
    assert.equal(listeners.size, 0)
    assert.deepEqual(fetched, ['/docs/old/', '/docs/next/'])
  } finally {
    if (mounted) await React.act(async () => root.unmount())
    dom.window.close()
  }
})
