import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import ts from 'typescript'
import { readFleetRoster } from '../server/lib/fleet-roster-page.mjs'
import { createHeldAgentLookup } from '../src/fleet/held-agent-lookup.mjs'

function shippedFunction(path, name, context) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const node = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(node, `shipped ${name} exists`)
  const compiled = ts.transpileModule(node.getText(parsed).replace(/^export /, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  return vm.runInNewContext(`${compiled}; ${name}`, context)
}

// Execute the shipped picker hook. The shared roster subscription is the
// boundary; terminal traffic and responsiveness to its updates are under test.
test('terminal card follows awake deltas after one bootstrap without roster polling', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  const saved = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(key => [key, globalThis[key]]))
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const agent = (id, status, extra = {}) => ({ id, friendly_name: id, runtime_status: { status }, ...extra })
  let held = [agent('awake', 'awake'), agent('sleeping', 'hibernating'), agent('dead', 'awake', { dead: true }), agent('human', 'here', { human: true })]
  const listeners = new Set()
  const requests = []
  const intervals = new Set()
  let bootstraps = 0
  const useAgents = shippedFunction('../src/shapes/TerminalShape.tsx', 'useAgents', {
    useState: React.useState, useEffect: React.useEffect,
    loadAwakeFleetAgents: async () => { bootstraps++ },
    useFleetAgentsSelection: select => select(React.useSyncExternalStore(
      listener => { listeners.add(listener); return () => listeners.delete(listener) },
      () => held,
    )),
    fleetEphemeral: async (type, payload) => {
      requests.push({ type, payload })
      return { agents: payload.cursor ? [] : held, nextCursor: payload.cursor ? null : 'next-page' }
    },
    setInterval: callback => { intervals.add(callback); return callback },
    clearInterval: callback => intervals.delete(callback),
  })
  function Picker() {
    const result = useAgents()
    // Allow the old hook's return shape so the counterfactual fails on its
    // network requests rather than on an unrelated return-type change.
    const agents = result.agents || result
    return React.createElement('select', null, agents.map(a => React.createElement('option', { key: a.id, value: a.id }, a.friendly_name)))
  }
  const root = createRoot(document.getElementById('root'))
  const options = () => [...document.querySelectorAll('option')].map(node => node.value)
  try {
    await React.act(async () => root.render(React.createElement(Picker)))
    assert.equal(requests.length, 0, 'mounting a terminal must not page the roster')
    assert.equal(intervals.size, 0, 'a terminal must not start another roster polling timer')
    assert.equal(bootstraps, 1, 'the complete awake set is requested once on mount')
    assert.deepEqual(options(), ['awake'])
    await React.act(async () => {
      held = [agent('awake', 'hibernating'), agent('sleeping', 'awake'), agent('new-agent', 'awake')]
      for (const listener of [...listeners]) listener()
    })
    assert.deepEqual(options(), ['sleeping', 'new-agent'], 'sleep, wake and mint updates reach the picker immediately')
    assert.equal(requests.length, 0, 'roster updates require no terminal-specific reads')
    assert.equal(bootstraps, 1, 'deltas do not repeat the awake bootstrap')
  } finally {
    await React.act(async () => root.unmount())
    assert.equal(listeners.size, 0, 'unmount releases the shared subscription')
    dom.window.close()
    Object.assign(globalThis, saved)
  }
})

test('awake agent 101 beyond the first held page is hydrated through the server filter', async () => {
  const awake = Array.from({ length: 201 }, (_, index) => ({
    id: `fleet:${index + 1}`, friendly_name: `agent-${index + 1}`, human: false, dead: false,
    runtime_status: { kind: 'ai', status: 'awake' },
  }))
  const sleeping = Array.from({ length: 1000 }, (_, index) => ({
    id: `fleet:sleep-${index}`, human: false, dead: false,
    runtime_status: { kind: 'ai', status: 'hibernating', evidence: { liveness: 'alive' } },
  }))
  const held = new Map(awake.slice(0, 100).map(agent => [agent.id, agent]))
  const lookedUp = []
  let applied
  const hydrated = new Promise(resolve => { applied = resolve })
  const ensureHeld = createHeldAgentLookup({
    isHeld: id => held.has(id), delayMs: 0,
    fetchAgents: async ids => { lookedUp.push(...ids); return awake.filter(agent => ids.includes(agent.id)) },
    apply: rows => { for (const row of rows) held.set(row.id, row); if (held.size === awake.length) applied() },
  })
  const requests = []
  let finishInit
  const init = new Promise(resolve => { finishInit = resolve })
  const ensureAwake = shippedFunction('../src/fleet-data-adapter.ts', 'loadAwakeFleetAgents', {
    URLSearchParams, ensureInit: () => init, getFleetHttpBase: () => 'https://example.test', ensureFleetAgentsHeld: ensureHeld,
    fetch: async raw => {
      const url = new URL(raw)
      requests.push(url)
      assert.equal(url.pathname, '/api/fleet-table')
      assert.equal(url.searchParams.get('filter'), 'awake & !human')
      const page = await readFleetRoster({
        getFleetTableSnapshot: async () => ({ roster: [...awake, ...sleeping], pendingShells: [], wholeFleet: { total: 1201, dead: 0 } }),
      }, Object.fromEntries(url.searchParams))
      assert.ok(page.agents.length <= 200, 'each server-filtered response is bounded')
      assert.ok(page.agents.every(agent => agent.runtime_status.status === 'awake'), 'server filtering never ships the 1000 sleeping rows')
      return { ok: true, json: async () => page }
    },
  })
  assert.equal(held.has('fleet:101'), false, 'control: agent 101 starts off the first page')
  const bootstrap = ensureAwake()
  assert.equal(requests.length, 0, 'hydration waits until the initial held page cannot overwrite it')
  finishInit()
  await bootstrap
  await hydrated
  assert.equal(held.size, 201)
  assert.equal(held.get('fleet:101').friendly_name, 'agent-101')
  assert.equal(lookedUp.length, 101, 'only missing awake full rows are fetched')
  assert.ok(lookedUp.includes('fleet:101'))
  assert.ok(lookedUp.every(id => !id.startsWith('fleet:sleep-')))
  assert.equal(requests.length, 2, 'filtered paging retains every eligible agent past the first filtered page')
})
