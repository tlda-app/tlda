import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'xterm') return { url: 'data:text/javascript,export class Terminal {}', shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return next(url, context)
  },
})

test('unchanged search result HTML preserves its DOM across parent updates', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/' })
  ;(dom.window as any).__TLDA_CONFIG__ = {
    name: 'testing', database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' }, licenseKey: '',
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    MutationObserver: dom.window.MutationObserver,
    BroadcastChannel: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement: h } = React
  const { createRoot } = await import('react-dom/client')
  const { FleetSearchResultsView } = await import('../src/shapes/FleetSearchResultsView')
  const { renderMarkdown } = await import('../src/fleet/utils.mjs')

  const results = Array.from({ length: 3 }, (_, i) => ({
    id: i + 1, source: 'fleet', type: 'chat', from: 'fleet:example',
    text: `Result ${i}: **unchanged text**`, timestamp: '2026-01-01T12:00:00Z',
  }))
  const mountResultFolds = () => () => {} // These text-only hits have no fold controls.
  let label = 'Example'
  const render = (loading = false) => root.render(h(FleetSearchResultsView, {
    results: results.map(result => ({ ...result })), loading, searched: true,
    mountResultFolds, expandedSearchGroups: {}, setExpandedSearchGroups: () => {}, agents: [],
    // Context/callback identities can change without changing rendered content.
    ctx: {
      viewerIsHuman: true, agentLabel: () => label, getNickClass: () => 'nick-agent-0',
      isHumanId: () => false, getAgents: () => [], getTasks: () => [], renderMarkdown,
    },
    onOpenChatForResult: () => {},
  }))
  const root = createRoot(document.getElementById('root')!)
  try {
    await act(async () => render())
    const bodies = () => [...document.querySelectorAll('.fleet-search-result > div')]
    const originalBodies = bodies()
    const originalLines = originalBodies.map(body => body.firstChild)
    assert.equal(originalLines.length, 3, 'the real result renderer must produce three rows')
    assert.ok(originalLines.every(Boolean))
    const selection = dom.window.getSelection()!
    const selectedText = originalBodies[0].querySelector('strong')!.firstChild!
    const range = document.createRange()
    range.selectNodeContents(selectedText)
    selection.addRange(range)
    const selected = selection.toString()
    assert.ok(selected.length > 0)

    let writes = 0
    const innerHTML = Object.getOwnPropertyDescriptor(dom.window.Element.prototype, 'innerHTML')!
    for (const body of originalBodies) Object.defineProperty(body, 'innerHTML', {
      configurable: true, get() { return innerHTML.get!.call(this) },
      set(value) { writes++; innerHTML.set!.call(this, value) },
    })
    for (let i = 0; i < 5; i++) await act(async () => render(i % 2 === 0))
    console.log(`unchanged result updates: innerHTML writes=${writes}`)
    assert.equal(writes, 0, 'parent updates must not replace unchanged result HTML')
    assert.deepEqual(bodies().map(body => body.firstChild), originalLines)
    assert.equal(selection.toString(), selected, 'a selection in an unchanged result must survive')

    // Positive controls: a changed result and a changed label must still render.
    results[1] = { ...results[1], text: 'A changed **result**' }
    await act(async () => render())
    assert.equal(writes, 1, 'only the changed result needs a DOM replacement')
    assert.match(originalBodies[1].textContent!, /A changed result/)
    assert.equal(originalBodies[0].firstChild, originalLines[0])
    label = 'Renamed'
    await act(async () => render())
    assert.equal(writes, 4, 'changed participant labels must update all affected rows')
    assert.ok(bodies().every(body => body.textContent!.includes('Renamed')))
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
