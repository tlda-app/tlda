import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

// The real project-listing hook over a substituted fleet transport: the
// transport's `subscribe` is recorded so the test can raise `projects` and
// `connection` events, and `fetch` answers /api/projects as the server does.
const fleetData = new URL('../src/fleet/fleet-data.mjs', import.meta.url)
const exported = new Set<string>()
for (const match of readFileSync(fleetData, 'utf8').matchAll(/^export (?:async )?(?:function|const|let) (\w+)/gm)) exported.add(match[1])
for (const match of readFileSync(fleetData, 'utf8').matchAll(/^export \{ (\w+) \}/gm)) exported.add(match[1])
registerHooks({ load(url, context, next) {
  if (url !== fleetData.href) return next(url, context)
  const own = new Set(['init', 'subscribe', 'getHumanId'])
  const stubs = [...exported].filter(name => !own.has(name)).map(name => `export const ${name} = () => undefined`).join('\n')
  return { format: 'module', shortCircuit: true, source: `${stubs}
    export const init = async () => {}
    export const getHumanId = () => 'fleet:skip'
    export const subscribe = (type, _key, fn) => { (globalThis.mintHarness.handlers[type] ||= []).push(fn); return () => {} }` }
} })

test('the mint picker keeps its choices through a rebuild and recovers when the socket returns', async t => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/' })
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: '', ws: '' }, store: { http: '', ws: '' }, licenseKey: '', pages: 'store', basePath: '/' } })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  const harness = { handlers: {} as Record<string, ((ev?: any) => void)[]>, answer: 'ok' as 'ok' | 'down' | 'hang', fetches: 0 }
  Object.assign(globalThis, { mintHarness: harness })
  const originalFetch = globalThis.fetch
  let release: () => void = () => {}
  globalThis.fetch = (async () => {
    harness.fetches += 1
    if (harness.answer === 'hang') await new Promise<void>(resolve => { release = resolve })
    if (harness.answer === 'down') return new Response(JSON.stringify({ error: 'no daemon for mini:testing', projects: [] }), { status: 409 })
    return new Response(JSON.stringify({ projects: [{ name: 'qtm285' }, { name: 'paper' }] }))
  }) as typeof fetch
  const React = await import('react')
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { useFleetMintProjects } = await import('../src/fleet-data-adapter')
  let seen: { projects: { name: string }[], loading: boolean, error: string } = { projects: [], loading: false, error: '' }
  const Probe = () => { seen = useFleetMintProjects('fleet:skip'); return null }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; dom.window.close() })
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

  await act(async () => root.render(createElement(Probe)))
  await settle()
  assert.deepEqual(seen.projects.map(p => p.name), ['paper', 'qtm285'])

  // A project rebuild announces `projects`; while that refetch is in flight
  // the choices already shown stay.
  harness.answer = 'hang'
  await act(async () => { for (const fn of harness.handlers.projects) fn() })
  assert.equal(seen.loading, true)
  assert.deepEqual(seen.projects.map(p => p.name), ['paper', 'qtm285'], 'a revalidation does not blank the list')
  harness.answer = 'ok'
  await act(async () => release())
  await settle()

  // Server restart: the fetch made while the mint daemon is not back fails...
  harness.answer = 'down'
  await act(async () => { for (const fn of harness.handlers.projects) fn() })
  await settle()
  assert.match(seen.error, /no daemon/)
  // ...and the tab asks again when its own socket is back.
  harness.answer = 'ok'
  const before = harness.fetches
  await act(async () => { for (const fn of harness.handlers.connection || []) fn({ connected: true }) })
  await settle()
  assert.equal(harness.fetches, before + 1)
  assert.equal(seen.error, '')
  assert.deepEqual(seen.projects.map(p => p.name), ['paper', 'qtm285'])
})
