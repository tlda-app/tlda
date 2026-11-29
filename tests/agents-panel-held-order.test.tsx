// Agents lists hold their order while a person is interacting with them: the
// main panel while hovered or while a name is grabbed, the chat filter's mini
// Agents picker for its whole open lifetime (on touch screens, where nothing
// hovers, too). Values keep refreshing in place; an explicit sort reorders on
// demand; rows a filter edit adds take their sorted slot, and the rows already
// matching do not reshuffle from activity. Passive order resumes afterwards.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

const React = await import('react')
const { act, createElement: h } = React
const { createRoot } = await import('react-dom/client')
const { heldOrder, useHeldOrder } = await import('../src/shapes/held-order')

type Row = { id: string; ago: string }
const sorted = (rows: Row[]) => rows

function List({ rows, holding, sort }: { rows: Row[]; holding: boolean; sort: string }) {
  const shown = useHeldOrder(rows, holding, sort, (row: Row) => row.id)
  return h('ol', null, shown.map(row => h('li', { key: row.id }, `${row.id} ${row.ago}`)))
}

async function mount() {
  const root = createRoot(document.getElementById('root')!)
  const render = (rows: Row[], holding: boolean, sort = 'active:desc') =>
    act(async () => root.render(h(List, { rows: sorted(rows), holding, sort })))
  const shown = () => [...document.querySelectorAll('li')].map(li => li.textContent)
  return { render, shown, unmount: () => act(async () => root.unmount()) }
}

test('while held, a live update refreshes values in place and moves no row; passive order resumes after', async () => {
  const list = await mount()
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: '5m' }], false)
  assert.deepEqual(list.shown(), ['a 1m', 'b 2m', 'c 5m'])
  // The person starts choosing a name.
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: '5m' }], true)
  // c acts: passively it would jump to the top.
  await list.render([{ id: 'c', ago: 'now' }, { id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }], true)
  assert.deepEqual(list.shown(), ['a 1m', 'b 2m', 'c now'], 'c shows its new value where it was')
  // The interaction ends: the activity order returns.
  await list.render([{ id: 'c', ago: 'now' }, { id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }], false)
  assert.deepEqual(list.shown(), ['c now', 'a 1m', 'b 2m'])
  await list.unmount()
})

test('while held, a row a filter edit adds takes its sorted slot, and an explicit sort reorders at once', async () => {
  const list = await mount()
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: '5m' }], true)
  await list.render([{ id: 'c', ago: 'now' }, { id: 'd', ago: '30s' }, { id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }], true)
  assert.deepEqual(list.shown(), ['a 1m', 'd 30s', 'b 2m', 'c now'], 'd enters at its slot; a, b, c keep their order')
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: 'now' }, { id: 'd', ago: '30s' }], true, 'name:asc')
  assert.deepEqual(list.shown(), ['a 1m', 'b 2m', 'c now', 'd 30s'], 'the sort the person chose applies now')
  await list.unmount()
})

test('heldOrder keeps the held rows\' order and drops rows that no longer match', () => {
  const rows = ['c', 'x', 'a'].map(id => ({ id }))
  assert.deepEqual(heldOrder(['a', 'b', 'c'], rows, row => row.id).map(row => row.id), ['a', 'x', 'c'])
  assert.deepEqual(heldOrder(null, rows, row => row.id).map(row => row.id), ['c', 'x', 'a'], 'nothing held: the current order')
})

// The two lists hold through the hook above: the panel while hovered or while a
// name is grabbed, the picker for as long as it is open. Read from the
// components' source because their data comes from the live fleet connection.
test('the Agents panel holds while hovered or grabbing; the chat filter picker holds while open', () => {
  const panel = readFileSync(new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url), 'utf8')
  assert.match(panel, /const shownAgents = useHeldOrder\(sortedAgents, panelHovered \|\| grabbing, `\$\{view\.sort\}:\$\{view\.asc\}`, agentId\)/)
  assert.match(panel, /projectFleetAgentDirectoryFolding\(shownAgents,/, 'the rows shown are the held ones')
  assert.match(panel, /onPointerEnter=\{\(\) => setPanelHovered\(true\)\}\s+onPointerLeave=\{\(\) => setPanelHovered\(false\)\}/)
  assert.match(panel, /dragRef\.current = initialDrag\s+setGrabbing\(true\)/, 'a grab starts the hold')
  const chat = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  assert.match(chat, /const filterRows = useHeldOrder\(sortedFilterRows, true, 'picker', filterRowId\)/, 'open is hovering, touch included')
})
