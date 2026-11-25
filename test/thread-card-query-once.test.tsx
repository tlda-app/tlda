import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

// A thread card re-runs its recorded `thread` call as a `fleet-search`. The card
// lives inside a chat row, and the row rebuilds its card roots every time its
// HTML changes -- which, for an activity group on a live stream, is every new
// activity row from that agent. This counts the searches those rebuilds issue.
//
// `searchFleet` is the one function that sends `fleet-search`; the chat shape's
// import of it is pointed at a counter. Everything else is the real module.
const adapterUrl = pathToFileURL(new URL('../src/fleet-data-adapter.ts', import.meta.url).pathname).href
const countingAdapter = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(adapterUrl)}
export function searchFleet(...args) { return globalThis.__threadCardSearch(...args) }
`)}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'xterm') {
      return { shortCircuit: true, url: 'data:text/javascript,export class Terminal {}' }
    }
    if (specifier === '../fleet-data-adapter' && context.parentURL?.endsWith('/src/shapes/FleetChatShape.tsx')) {
      return { shortCircuit: true, url: countingAdapter }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return nextLoad(url, context)
  },
})

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', runScripts: 'dangerously' })
Reflect.set(dom.window, '__TLDA_CONFIG__', {
  name: 'test',
  database: { http: 'http://localhost', ws: 'ws://localhost' },
  store: { http: 'http://localhost', ws: 'ws://localhost' },
  licenseKey: '',
})
for (const [key, value] of Object.entries({
  window: dom.window,
  React,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  history: dom.window.history,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement,
  SVGElement: dom.window.SVGElement,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  PointerEvent: dom.window.PointerEvent ?? dom.window.Event,
  getComputedStyle: dom.window.getComputedStyle,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (handle: number) => clearTimeout(handle),
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} },
  WebSocket: class extends dom.window.EventTarget {
    static OPEN = 1
    readyState = 1
    send() {}
    close() {}
  },
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Reflect.set(globalThis, key, value)
}

const { renderActivityGroup } = await import('../src/fleet/activity-render.mjs')
const { ChatMessageRow } = await import('../src/shapes/FleetChatShape')

const renderCtx = () => ({
  agentLabel: (id: any) => String(id),
  getNickClass: () => 'nick-agent-0',
  getAgents: () => [],
  getTasks: () => [],
  renderMarkdown: (html: string) => html,
  highlightSyntax: (code: string) => code,
  langFromFilePath: () => '',
  viewerIsHuman: true,
})

let calls: any[][] = []
let answer: (...args: any[]) => Promise<any[]> = async () => []
Reflect.set(globalThis, '__threadCardSearch', (...args: any[]) => {
  calls.push(args)
  return answer(...args)
})

function threadEvents(count: number, bodyChars = 40) {
  return Array.from({ length: count }, (_, i) => ({
    source: 'fleet',
    id: i + 1,
    type: 'chat',
    timestamp: new Date(Date.UTC(2026, 10, 23, 8, 0, i)).toISOString(),
    from: 'fleet:skip',
    recipients: ['fleet:caller'],
    text: `message ${i + 1} ${'x'.repeat(bodyChars)}`,
  }))
}

// The activity group a thread call sits in: the call, then whatever the same
// agent did after it. Each further row is a new message on the live stream.
let callCounter = 0
function rowHtml(after: number, input: Record<string, unknown> = { agent: 'skip', page_size: 120 }) {
  const group = [{
    from: 'fleet:caller',
    timestamp: '2026-11-23T08:30:00.000Z',
    _toolName: 'mcp__tlda__thread',
    _toolInput: input,
  }]
  for (let i = 0; i < after; i++) {
    group.push({
      from: 'fleet:caller',
      timestamp: new Date(Date.UTC(2026, 10, 23, 8, 31, i)).toISOString(),
      _toolName: 'Bash',
      _toolInput: { command: `echo ${++callCounter}` },
    } as any)
  }
  return `<div class="chat-activity-inline-wrap">${renderActivityGroup(group, renderCtx())}</div>`
}

function mountRow(expandedRowsRef = { current: new Set<string>() }) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const postProcess = (html: string) => html
  const render = (html: string, ctx = renderCtx()) => act(async () => {
    root.render(
      <ChatMessageRow
        html={html}
        postProcess={postProcess}
        itemKey="activity:db1"
        expandedRowsRef={expandedRowsRef}
        semanticRenderCtx={ctx}
        currentProject="course"
        hostShapeId={'shape:chat' as any}
        semanticOperationPageSize={20}
        editor={{} as any}
      />,
    )
  })
  return { container, render, unmount: () => act(async () => root.unmount()) }
}

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

async function storm(row: ReturnType<typeof mountRow>, input?: Record<string, unknown>) {
  for (let i = 1; i <= 40; i++) {
    await row.render(rowHtml(i, input))
    await row.render(rowHtml(i, input), renderCtx())
  }
}

test('a thread card searches once while its row rebuilds for new messages before the read returns', async () => {
  calls = []
  let release: (rows: any[]) => void = () => {}
  answer = () => new Promise(resolve => { release = resolve })
  const row = mountRow()
  const input = { agent: 'skip', page_size: 120, since: '1h' }

  await row.render(rowHtml(0, input))
  await storm(row, input)
  release(threadEvents(5))
  await settle()

  assert.equal(calls.length, 1, `searches issued: ${calls.length}`)
  assert.equal(calls[0][1], 120)
  assert.equal(calls[0][2].me, 'fleet:caller')
  assert.match(row.container.textContent || '', /message 5/)
  await row.unmount()
})

test('a thread card whose rows are large searches once across rebuilds', async () => {
  calls = []
  answer = async () => threadEvents(120, 3_000)
  const row = mountRow()
  const input = { agent: 'skip', page_size: 120, since: '2h' }

  await row.render(rowHtml(0, input))
  await settle()
  for (let i = 1; i <= 40; i++) {
    await row.render(rowHtml(i, input))
    await settle()
  }

  assert.equal(calls.length, 1, `searches issued: ${calls.length}`)
  assert.match(row.container.textContent || '', /message 120/)
  await row.unmount()
})

test('a failed thread read is not re-issued by rebuilds, only by Retry', async () => {
  calls = []
  answer = async () => { throw new Error('search timed out after 12000ms') }
  const row = mountRow()
  const input = { agent: 'skip', page_size: 120, since: '3h' }

  await row.render(rowHtml(0, input))
  await settle()
  for (let i = 1; i <= 40; i++) {
    await row.render(rowHtml(i, input))
    await settle()
  }
  assert.equal(calls.length, 1, `searches issued: ${calls.length}`)
  assert.match(row.container.textContent || '', /search timed out/)

  answer = async () => threadEvents(3)
  await act(async () => {
    row.container.querySelector<HTMLElement>('.semantic-operation-more')!
      .dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
  })
  await settle()
  assert.equal(calls.length, 2, `searches issued: ${calls.length}`)
  assert.match(row.container.textContent || '', /message 3/)
  await row.unmount()
})

test('a thread card searches again when its arguments change, once per change', async () => {
  calls = []
  answer = async () => threadEvents(3)
  const row = mountRow()

  await row.render(rowHtml(0, { agent: 'skip', page_size: 120, since: '4h' }))
  await settle()
  await row.render(rowHtml(0, { agent: 'skip', page_size: 120, since: '5h' }))
  await settle()
  for (let i = 1; i <= 10; i++) {
    await row.render(rowHtml(i, { agent: 'skip', page_size: 120, since: '5h' }))
    await settle()
  }

  assert.equal(calls.length, 2, `searches issued: ${calls.length}`)
  assert.notEqual(calls[0][2].since, calls[1][2].since)
  await row.unmount()
})

test('an open recorded reasoning block survives updated activity and virtual row remount until closed', async () => {
  const stored = JSON.parse(readFileSync(new URL('../tests/fixtures/fold-collapse-recorded-events.json', import.meta.url), 'utf8'))
  const event = stored.events.find((e: any) => e.id === 10669115)
  const thinking = { _dbId: event.id, from: event.agent, timestamp: event.ts, _toolName: event.tool, _toolArg: event.arg }
  const render = (more: string) => renderActivityGroup([{ ...thinking, _toolArg: thinking._toolArg + more }], renderCtx())
  const remembered = { current: new Set<string>() }
  let row = mountRow(remembered)
  const full = () => row.container.querySelector<HTMLElement>('.reasoning-full')!
  await row.render(render(''))
  assert.equal(full().style.display, 'none')
  row.container.querySelector<HTMLElement>('.reasoning-expand')!.click()
  assert.equal(full().style.display, '')
  await row.render(render(' continued'))
  assert.equal(full().style.display, '')
  assert.match(full().textContent!, /continued/)
  await row.unmount()
  row = mountRow(remembered)
  await row.render(render(' continued again'))
  assert.equal(full().style.display, '')
  await act(async () => {
    row.container.querySelector('.semantic-operation-collapse')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
  })
  await row.render(render(' done'))
  assert.equal(full().style.display, 'none')
  await row.unmount()
})
