import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Mount the production controls and production identity/agent React hooks.
// Substitute only app store/transport boundaries; no live UI acceptance claim.
registerHooks({ load(url, context, next) {
  const module = (source: string) => ({ format: 'module' as const, shortCircuit: true, source })
  if (url.endsWith('.css')) return module('')
  if (url.includes('/tldraw/dist') || url.includes('/tldraw/src/index')) return module('export const HTMLContainer=()=>null, useEditor=()=>null, useValue=()=>null, stopEventPropagation=event=>event.stopPropagation()')
  if (/\/src\/useYjsSync\.tsx?$/.test(url)) return module('export const onBuildProgressSignal=()=>()=>{}')
  if (url.endsWith('/src/preferences.ts')) return module(`
    export const getPref=()=>globalThis.depthHarness.choices, setPref=()=>{globalThis.depthHarness.writes++}, subscribePref=fn=>globalThis.depthHarness.subscribe('prefs',fn),
      whenPrefsLoaded=()=>globalThis.depthHarness.prefsReady, loadPrefs=async()=>{};
  `)
  if (url.endsWith('/src/fleet/fleet-data.mjs')) return module(`
    const h=globalThis.depthHarness;
    export const init=async()=>{}, subscribe=(channel,filter,fn)=>h.subscribe(channel,fn), getFleetHttpBase=()=> 'https://tlda.test',
      getAgents=()=>h.agents, getAgent=id=>h.agents.find(a=>a.id===id), getAgentTotals=()=>({}),
      getTasks=()=>[], getItems=()=>[], getHumanId=()=>h.identity.id, getHumanName=()=>h.identity.name,
      isIdentityResolved=()=>h.identity.identityResolved, needsIdentity=()=>h.identity.needsIdentity,
      ensureFleetAgentsHeld=ids=>h.lookups.push(ids), holdFleetAgentsForFilter=()=>()=>{}, getLastEventId=()=>0;
    ${['loadNextAgentsPage','login','registerHuman','sendMessage','receiveFilterEvents','matchesFilter','resolveFilter','respawnAgent','killSession','hibernateSession','spawnAgent','isConnected','injectOptimisticEvent','updateOptimisticEvent','removeOptimisticEvent','reconcileOptimistic','fleetEphemeral','fleetDurable','dismissItem'].map(name => `export const ${name}=()=>{};`).join('\n')}
  `)
  return next(url, context)
} })

test('late own human row enables mounted depth controls; loading and nonhuman states explain their refusal', async t => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'testing', database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  const originalSetInterval = globalThis.setInterval
  // Browser-owned telemetry timers are disposed with this DOM, as in a tab.
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as any
  let resolvePrefs!: () => void, resolveSource!: () => void
  const prefsReady = new Promise<void>(resolve => { resolvePrefs = resolve })
  const sourceReady = new Promise<void>(resolve => { resolveSource = resolve })
  const subscribers = new Map<string, Set<(event: any) => void>>()
  const human = 'fleet:existing-human'
  const harness = {
    identity: { id: human as string | null, name: 'existing-human', identityResolved: true, needsIdentity: false },
    agents: [] as any[], lookups: [] as string[][], writes: 0, prefsReady, choices: {} as Record<string, unknown>,
    subscribe(channel: string, fn: (event: any) => void) {
      if (!subscribers.has(channel)) subscribers.set(channel, new Set())
      subscribers.get(channel)!.add(fn)
      return () => subscribers.get(channel)!.delete(fn)
    },
    emit(channel: string, event: any) { subscribers.get(channel)?.forEach(fn => fn(event)) },
  }
  Object.assign(globalThis, { depthHarness: harness })
  const originalFetch = globalThis.fetch
  let unmount = async () => {}
  t.after(async () => {
    await unmount()
    dom.window.close()
    globalThis.fetch = originalFetch
    globalThis.setInterval = originalSetInterval
  })
  const revision = '1'.repeat(40)
  globalThis.fetch = async () => {
    await sourceReady
    return new Response('## A {#a}\n\n- Main\n\n## B {#b}\n\n- More\n', { headers: { 'X-TLDA-Source-Revision': revision } })
  }
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { DeckWorkflowControls } = await import('../src/DeckWorkflow')
  const root = createRoot(document.getElementById('root')!)
  unmount = async () => { await act(async () => root.unmount()) }
  const doc = { name: 'deck', pages: [{ source: { file: 'deck.qmd' }, shapeId: 'shape:deck' }], slideInfo: [{ slides: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], build: { sourceRevision: revision } }] } as any
  await act(async () => root.render(createElement(DeckWorkflowControls, {
    document: doc, currentSlide: 0, deckLoads: 0,
    arrangementControl: createElement('button', { 'aria-label': 'Return to deck preview' }, 'Preview'),
  })))
  const selects = () => [...document.querySelectorAll<HTMLSelectElement>('.deck-workflow-controls select')]
  const menus = () => [...document.querySelectorAll<HTMLDetailsElement>('.deck-workflow-controls details')]
  const statuses = () => [...document.querySelectorAll('[role="status"]')].map(node => node.textContent).join(' ')
  assert.equal(selects().length, 2, 'deck and current-slide selectors share one toolbar menu')
  assert.ok(menus().every(menu => !menu.open), 'options begin collapsed')
  assert.equal(document.querySelector('.deck-slide-depth'), null, 'no stray per-slide badges')
  assert.equal(selects()[0].value, '4')
  assert.equal(selects()[1].value, 'inherit')
  assert.ok(document.querySelector('.deck-options-toolbar > button[aria-label="Return to deck preview"]'), 'arrangement control remains outside the collapsed menu')
  const pending = statuses()
  await act(async () => { resolvePrefs(); resolveSource() })
  console.log('ready source/prefs, missing own row:', JSON.stringify({ disabled: selects().map(node => node.disabled), status: statuses(), lookups: harness.lookups }))
  assert.deepEqual(harness.lookups, [[human]], 'request only the existing own row, independent of roster pagination')
  assert.match(pending, /preferences/)
  assert.match(pending, /rendered source/)
  assert.match(statuses(), /human record.*existing-human/i)
  assert.ok(selects().every(node => node.disabled))
  await act(async () => {
    harness.agents = [{ id: human, human: true }]
    harness.emit('agents', { agents: harness.agents })
    await new Promise(resolve => setTimeout(resolve, 35))
  })
  console.log('own human row arrived without remount:', JSON.stringify({ disabled: selects().map(node => node.disabled), status: statuses() }))
  assert.ok(selects().every(node => !node.disabled))
  assert.equal(statuses(), '')
  // The production source loader, preference subscription and notice rendering
  // must compare generated title metadata without a permanent notice.
  const { slideSources, sourceAtDepth, sourceSlideOrder } = await import('../shared/deck-workflow.mjs')
  const deckSource = '---\ntitle: Lesson\n---\n\n## A {#a}\n\n- Main\n\n## B {#b}\n\n- More\n'
  const generatedSlides = [{ id: 'title-slide', title: 'Lesson', sourceLine: null, sourceKind: 'title-metadata' }, ...doc.slideInfo[0].slides]
  const generatedDoc = { ...doc, slideInfo: [{ ...doc.slideInfo[0], slides: generatedSlides }] }
  const baseline = (depth: 2 | 3 | 4) => ({ depth, revision, order: sourceSlideOrder(deckSource, generatedSlides), source: Object.fromEntries(Object.entries(slideSources(deckSource, generatedSlides)).map(([id, text]) => [id, text == null ? null : sourceAtDepth(text, depth)])) })
  const loadedFetch = globalThis.fetch
  let currentSource = deckSource
  const head = '2'.repeat(40)
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/source-changes')) return Response.json({ base: revision, head, changed: [], deleted: [] })
    const retained = url.searchParams.has('revision')
    return new Response(retained ? deckSource : currentSource, { headers: { 'X-TLDA-Source-Revision': retained ? revision : head } })
  }
  let reload = 1
  const reloadDeck = () => root.render(createElement(DeckWorkflowControls, { document: generatedDoc, currentSlide: 0, deckLoads: reload++ }))
  for (const depth of [2, 3, 4] as const) {
    await act(async () => {
      harness.choices = JSON.parse(JSON.stringify({ deck: { global: baseline(depth) } }))
      harness.emit('prefs', {})
      reloadDeck()
    })
    assert.equal(statuses(), '')
  }
  currentSource = deckSource.replace('title: Lesson', 'title: Changed lesson')
  await act(async () => reloadDeck())
  assert.match(statuses(), /Content changed.*slide 1/)
  currentSource = deckSource.replace('Main', 'Visible edit')
  await act(async () => reloadDeck())
  assert.match(statuses(), /Content changed.*slide 2/)
  // Even a second reload of the same head preserves the older reviewed build.
  await act(async () => reloadDeck())
  assert.match(statuses(), /Content changed.*slide 2/)
  globalThis.fetch = loadedFetch
  await act(async () => {
    harness.choices = {}
    harness.emit('prefs', {})
    root.render(createElement(DeckWorkflowControls, { document: doc, currentSlide: 1, deckLoads: reload++ }))
  })
  await act(async () => {
    const selected = { depth: 2, revision, order: ['b', 'a', 'removed'], source: { a: '## A\n', b: '## B\n', removed: '## Removed\n' } }
    harness.choices = { deck: { global: selected, slides: { b: { ...selected, depth: 3 } } } }
    harness.emit('prefs', {})
  })
  assert.equal(selects()[0].value, '2')
  assert.equal(selects()[1].value, '3', 'toolbar shows the current slide override')
  assert.ok(menus().every(menu => !menu.open))
  const marker = document.querySelector('[aria-label="Slide notices available"]')!
  assert.ok(marker && !marker.closest('.bookLayersPopup'), 'notice marker remains outside the collapsed popup')
  assert.match(statuses(), /Reviewed slides removed.*Removed/)
  assert.match(statuses(), /Reviewed slide order changed/)
  const deckMenu = document.querySelector<HTMLDetailsElement>('.deck-options')!
  deckMenu.open = true
  deckMenu.querySelector('summary')!.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
  assert.equal(deckMenu.open, true, 'press inside the popup keeps it open')
  const stopOnDoc = (event: Event) => event.stopImmediatePropagation()
  window.document.addEventListener('pointerdown', stopOnDoc, true)
  window.document.body.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
  window.document.removeEventListener('pointerdown', stopOnDoc, true)
  assert.equal(deckMenu.open, false, 'outside pointer dismisses the popup past document capture listeners')
  const slideFrame = window.document.createElement('iframe')
  window.document.body.appendChild(slideFrame)
  deckMenu.open = true
  window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'tlda-pointerdown' }, source: slideFrame.contentWindow }))
  assert.equal(deckMenu.open, false, 'press inside a slide iframe dismisses the popup')
  slideFrame.remove()
  let escapedKeys = 0
  const onKey = () => { escapedKeys++ }
  window.addEventListener('keydown', onKey)
  await act(async () => deckMenu.querySelector('summary')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: ' ', bubbles: true })))
  window.removeEventListener('keydown', onKey)
  assert.equal(escapedKeys, 0, 'menu keyboard input does not advance the deck')
  await act(async () => { harness.choices = {}; harness.emit('prefs', {}) })
  assert.equal(selects()[0].value, '4')
  assert.equal(selects()[1].value, 'inherit')
  await act(async () => {
    harness.agents = []
    harness.emit('agents', { agents: [] })
    await new Promise(resolve => setTimeout(resolve, 35))
  })
  assert.ok(selects().every(node => node.disabled))
  assert.match(statuses(), /human record.*existing-human/i)
  assert.deepEqual(harness.lookups, [[human], [human]], 'a dropped own row is requested again without changing identity')
  await act(async () => {
    harness.agents = [{ id: human, human: true }]
    harness.emit('agents', { agents: harness.agents })
    await new Promise(resolve => setTimeout(resolve, 35))
  })
  assert.ok(selects().every(node => !node.disabled))
  // No automatic preference change, and synthetic changes remain untrusted.
  await act(async () => selects().forEach(select => select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))))
  assert.equal(harness.writes, 0)
  await act(async () => {
    harness.agents = [{ id: 'fleet:agent', human: false }]
    harness.identity = { ...harness.identity, id: 'fleet:agent', name: 'agent' }
    harness.emit('identity', harness.identity)
    harness.emit('agents', { agents: harness.agents })
    await new Promise(resolve => setTimeout(resolve, 35))
  })
  assert.ok(selects().every(node => node.disabled))
  assert.match(statuses(), /Only a human/)
  await act(async () => {
    harness.identity = { ...harness.identity, id: null, needsIdentity: true }
    harness.emit('identity', harness.identity)
  })
  assert.ok(selects().every(node => node.disabled))
  assert.match(statuses(), /Choose your human identity/)
  assert.equal(harness.writes, 0)
})
