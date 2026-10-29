import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import ts from 'typescript'

// Execute the shipped picker hook. The shared roster subscription is the
// boundary; terminal traffic and responsiveness to its updates are under test.
test('terminal picker follows held awake agents without fetching or polling the roster', async () => {
  const source = readFileSync(new URL('../src/shapes/TerminalShape.tsx', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('TerminalShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const hook = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'useAgents')
  assert.ok(hook, 'shipped terminal picker hook exists')
  const compiled = ts.transpileModule(hook.getText(parsed), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  const dom = new JSDOM('<div id="root"></div>')
  const saved = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(key => [key, globalThis[key]]))
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const agent = (id, status, extra = {}) => ({ id, friendly_name: id, runtime_status: { status }, ...extra })
  let held = [agent('awake', 'awake'), agent('sleeping', 'hibernating'), agent('dead', 'awake', { dead: true }), agent('human', 'here', { human: true })]
  const listeners = new Set()
  const requests = []
  const intervals = new Set()
  const useAgents = vm.runInNewContext(`${compiled}; useAgents`, {
    useState: React.useState, useEffect: React.useEffect,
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
    assert.deepEqual(options(), ['awake'])
    await React.act(async () => {
      held = [agent('awake', 'hibernating'), agent('sleeping', 'awake'), agent('new-agent', 'awake')]
      for (const listener of [...listeners]) listener()
    })
    assert.deepEqual(options(), ['sleeping', 'new-agent'], 'sleep, wake and mint updates reach the picker immediately')
    assert.equal(requests.length, 0, 'roster updates require no terminal-specific reads')
  } finally {
    await React.act(async () => root.unmount())
    assert.equal(listeners.size, 0, 'unmount releases the shared subscription')
    dom.window.close()
    Object.assign(globalThis, saved)
  }
})
