import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { JSDOM } from 'jsdom'
import React, { act } from 'react'

// A thread card re-runs its recorded `thread` call as a `fleet-search`. The card
// lives inside a chat row, and the row rebuilds its card roots every time its
// HTML changes -- which, for an activity group on a live stream, is every new
// activity row from that agent. This counts the searches those rebuilds issue.
//
// Both search entry points read fixture pages through the same counted adapter.
// The standalone panel's agent, project, and task subscriptions stay local here.
const adapterUrl = pathToFileURL(new URL('../src/fleet-data-adapter.ts', import.meta.url).pathname).href
const countingAdapter = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(adapterUrl)}
const empty = []
export const useFleetChatAgents = () => empty
export const useFleetProjects = () => empty
export const useFleetTasks = () => empty
export function searchFleet(...args) { return globalThis.__threadCardSearch(...args) }
`)}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Node resolves the package's UMD entry. Expose the named export that Vite uses.
    if (specifier === '@algolia/autocomplete-core' && context.parentURL?.endsWith('/FleetSearchShape.tsx')) {
      const source = `import core from ${JSON.stringify(nextResolve(specifier, context).url)}
        export const createAutocomplete = core.createAutocomplete`
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) }
    }
    if (specifier === 'xterm') {
      return { shortCircuit: true, url: 'data:text/javascript,export class Terminal {}' }
    }
    if (specifier === '../fleet-data-adapter' && /\/src\/shapes\/Fleet(?:Chat|Search)Shape\.tsx$/.test(context.parentURL ?? '')) {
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

const { createRoot } = await import('react-dom/client')
const { renderChatLine } = await import('../src/fleet/chat-render.mjs')
const { renderMarkdown } = await import('../src/fleet/utils.mjs')
const { renderActivityGroup, foldCollapseShell } = await import('../src/fleet/activity-render.mjs')
const { ChatMessageRow } = await import('../src/shapes/FleetChatShape')

const renderCtx = () => ({
  isHumanId: (id: string) => id === "fleet:skip",
  sendTargets: [],
  agentLabel: (id: any) => String(id),
  getNickClass: () => 'nick-agent-0',
  getAgents: () => [],
  getTasks: () => [],
  renderMarkdown: (html: string) => html,
  highlightSyntax: (code: string) => code,
  langFromFilePath: () => '',
  viewerIsHuman: true,
})

const recorded = JSON.parse(readFileSync(new URL('../tests/fixtures/fold-collapse-recorded-events.json', import.meta.url), 'utf8')).events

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
  const thinking = recordedActivity(10669115)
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

const context = { ...renderCtx(), foldHeights: { write: 3, md: 3, diff: 3 }, isHumanId: () => false, sendTargets: [] }
const lines = Array.from({ length: 18 }, (_, i) => 'line ' + i).join('\n')

function recordedActivity(id: number) {
  const ev = recorded.find((event: any) => event.id === id)
  return { _dbId: id, from: ev.agent, timestamp: ev.ts, _toolName: ev.tool, _toolArg: ev.arg, _toolInput: ev.input }
}

for (const [label, activity] of [
  ['recorded Bash', recordedActivity(10680918)],
  ['write', { _toolName: 'Write', _toolInput: { file_path: 'a.js', content: lines } }],
  ['Markdown write', { _toolName: 'Write', _toolInput: { file_path: 'a.md', content: lines } }],
  ['TeX write', { _toolName: 'Write', _toolInput: { file_path: 'a.tex', content: lines } }],
  ['edit diff', { _toolName: 'Edit', _toolInput: { file_path: 'a.txt', old_string: lines, new_string: lines + ' changed' } }],
] as const) {
  test(label + ' keeps the header and floating close in sync across row replacement', async () => {
    const row = mountRow()
    const html = renderActivityGroup([{ from: 'fleet:writer', ...activity }], context)
    const body = () => row.container.querySelector<HTMLElement>('.code-block-wrap > :is(.fold-body, pre)')!
    await row.render(html)
    assert.ok(body().classList.contains('code-collapsed'))
    row.container.querySelector<HTMLElement>('.code-block-toggle')!.click()
    await row.render(html + '<p>next message</p>')
    assert.equal(body().classList.contains('code-collapsed'), false)
    await act(async () => {
      row.container.querySelector('.code-block-wrap .semantic-operation-collapse')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
    })
    await row.render(html)
    assert.ok(body().classList.contains('code-collapsed'))
    await row.unmount()
  })
}

test('shortened tool arguments, delegation body and build header retain independent choices', async () => {
  const row = mountRow()
  const card = renderChatLine({ _evType: 'delegate', _taskId: 'test', from: 'fleet:writer',
    recipients: ['fleet:reader'], _message: 'Read the draft', _criteria: ['report'], _dbId: '9' }, context)
  // Build markup is normally emitted by FleetChatInner's build-result branch.
  const build = '<div class="build-result-card build-result-expanded">' + foldCollapseShell('build')
    + '<div class="build-result-header">Failed build</div><div class="build-result-body">detail</div></div>'
  const html = renderActivityGroup([recordedActivity(10669117)], context) + card + build
  const get = (sel: string) => row.container.querySelector<HTMLElement>(sel)!
  await row.render(html)
  get('.tool-line-expandable').click()
  get('.lc-expand-btn').click()
  get('.build-result-header').click()
  await row.render(html + '<p>next</p>')
  assert.ok(get('.tool-line-expandable').classList.contains('tool-line-expanded'))
  assert.equal(get('.tool-arg').innerHTML, get('.tool-line-expandable').dataset.fullArgHtml)
  assert.equal(get('.lc-more').style.display, '')
  assert.equal(get('.build-result-card').classList.contains('build-result-expanded'), false)
  get('.build-result-header').click()
  await act(async () => {
    for (const selector of ['.tool-line-expandable', '.lifecycle-card']) {
      get(selector + ' .semantic-operation-collapse').dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
    }
  })
  await row.render(html)
  assert.equal(get('.tool-line-expandable').classList.contains('tool-line-expanded'), false)
  assert.equal(get('.lc-more').style.display, 'none')
  assert.ok(get('.build-result-card').classList.contains('build-result-expanded'))
  await row.unmount()
})

test('a reasoning fold inside asynchronously read thread rows restores after the parent is replaced', async () => {
  const ev = recordedActivity(10669115)
  answer = async () => [{ source: 'fleet', id: ev._dbId, type: 'activity', from: ev.from, timestamp: ev.timestamp,
    text: ev._toolName, metadata: { tool: ev._toolName, arg: ev._toolArg } }]
  const row = mountRow()
  const draw = (n: number) => rowHtml(n, { agent: 'skip', since: '7h', page_size: 120 })
  await row.render(draw(0))
  await settle()
  row.container.querySelector<HTMLElement>('.thread-shell .reasoning-expand')!.click()
  await row.render(draw(1))
  await settle()
  assert.equal(row.container.querySelector<HTMLElement>('.thread-shell .reasoning-full')!.style.display, '')
  await row.unmount()
})

test('task-call message and details restore on remount and clear on floating close', async () => {
  const row = mountRow()
  const html = renderActivityGroup([{ from: 'fleet:writer', _dbId: 71, _toolName: 'mcp__tlda__report',
    _toolInput: { summary: lines.repeat(8) } }], context)
  const get = (sel: string) => row.container.querySelector<HTMLElement>(sel)
  await row.render(html)
  for (const part of ['message', 'details']) {
    await act(async () => { get('[data-task-call-open="' + part + '"]')!.click() })
  }
  await row.render(html + '<p>later</p>')
  assert.ok(get('.task-call-card pre.tool-detail'))
  assert.equal(get('[data-task-call-open="message"]'), null)
  await act(async () => {
    get('.semantic-operation-collapse')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
  })
  await row.render(html)
  assert.ok(get('[data-task-call-open="message"]'))
  assert.ok(get('[data-task-call-open="details"]'))
  await row.unmount()
})

test('semantic search retains revealed result groups when streamed activity remounts the card', async () => {
  answer = async () => threadEvents(12)
  const row = mountRow()
  const search = { from: 'fleet:caller', timestamp: '2026-11-23T08:30:00.000Z', _toolName: 'mcp__tlda__search', _toolInput: { query: 'semantic-fold-control' } }
  const html = renderActivityGroup([search], context)
  await row.render(html)
  await settle()
  const before = row.container.querySelectorAll('.fleet-search-result').length
  const more = row.container.querySelector<HTMLElement>('.fleet-search-load-more')!
  assert.ok(more)
  await act(async () => {
    for (const type of ['pointerdown', 'pointerup']) more.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true }))
  })
  const after = row.container.querySelectorAll('.fleet-search-result').length
  assert.equal(after, 12)
  assert.ok(after > before)
  await row.render(html + '<p>new activity</p>')
  await settle()
  assert.equal(row.container.querySelectorAll('.fleet-search-result').length, after)
  await row.unmount()
})

test('prepending a tool does not move the open code fold onto the new tool', async () => {
  const row = mountRow()
  const bash = recordedActivity(10680918)
  const write = { from: bash.from, _dbId: 995, _toolName: 'Write', _toolInput: { file_path: 'fresh.js', content: lines } }
  await row.render(renderActivityGroup([bash], context))
  row.container.querySelector<HTMLElement>('.code-block-toggle')!.click()
  await row.render(renderActivityGroup([write, bash], context))
  const cards = row.container.querySelectorAll('.code-card')
  assert.equal(cards.length, 2)
  assert.ok(cards[0].querySelector(':scope > .code-collapsed'))
  assert.equal(cards[1].querySelector(':scope > .code-collapsed'), null)
  await row.unmount()
})

test('the thread gap remembers its range across replacements and floating Collapse clears it', async () => {
  answer = async () => threadEvents(24)
  const row = mountRow()
  const draw = (n: number) => rowHtml(n, { agent: 'skip', since: '8h', page_size: 120 })
  const middle = () => row.container.querySelector<HTMLElement>('.pretty-more-rows')!
  await row.render(draw(0))
  await settle()
  assert.equal(middle().style.display, 'none')
  row.container.querySelector<HTMLElement>('.pretty-expand-btn')!.click()
  await row.render(draw(1))
  await settle()
  assert.equal(middle().style.display, '')
  await act(async () => {
    row.container.querySelector('.thread-shell > .semantic-operation-collapse')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
  })
  await row.render(draw(2))
  await settle()
  assert.equal(middle().style.display, 'none')
  await row.unmount()
})

test('the long single-line Show all control survives an inbound sibling message', async () => {
  const row = mountRow()
  const activity = recordedActivity(10669115)
  const html = renderActivityGroup([{ ...activity, _toolArg: activity._toolArg.replace(/\s+/g, ' ') }], context)
  await row.render(html)
  const control = row.container.querySelector<HTMLElement>('.reasoning-expand')!
  assert.match(control.textContent!, /show all \(1 lines\)/)
  control.click()
  await row.render(html + '<p>incoming</p>')
  assert.equal(row.container.querySelector<HTMLElement>('.reasoning-full')!.style.display, '')
  await row.unmount()
})

test('fenced code inside one semantic result stays open without opening a sibling result', async () => {
  const code = ['\u0060\u0060\u0060js', lines, '\u0060\u0060\u0060'].join('\n')
  answer = async () => threadEvents(2).map(event => ({ ...event, text: code }))
  const row = mountRow()
  const search = { from: 'fleet:caller', timestamp: '2026-11-23T08:30:00.000Z', _toolName: 'mcp__tlda__search', _toolInput: { query: 'two code results' } }
  const html = renderActivityGroup([search], context)
  const ctx = { ...context, renderMarkdown }
  await row.render(html, ctx)
  await settle()
  const toggles = () => row.container.querySelectorAll<HTMLElement>('.fleet-search-result .code-block-toggle')
  assert.equal(toggles().length, 2)
  toggles()[1].click()
  await row.render(html + '<p>later</p>', ctx)
  await settle()
  assert.match(toggles()[0].textContent!, /show all/)
  assert.equal(toggles()[1].textContent, 'collapse')
  await row.unmount()
})

test('semantic continuation appends older results without moving or reopening a code fold', async () => {
  const cursor = '2026-11-22T00:00:00.000Z'
  const code = ['\u0060\u0060\u0060js', lines, '\u0060\u0060\u0060'].join('\n')
  const rows = threadEvents(3).map(event => ({ ...event, text: code }))
  const older = { ...rows[2], timestamp: '2026-11-21T12:00:00.000Z' }
  calls = []
  answer = async (_query, _limit, filters) => filters.before === cursor
    ? [rows[1], older]
    : Object.assign(rows.slice(0, 2), { nextBefore: cursor })
  const row = mountRow()
  const search = { from: 'fleet:caller', timestamp: '2026-11-23T08:30:00.000Z',
    _toolName: 'mcp__tlda__search', _toolInput: { query: 'semantic continuation fold' } }
  const html = renderActivityGroup([search], context)
  const ctx = { ...context, renderMarkdown }
  const toggle = (id: number) => row.container.querySelector<HTMLElement>(
    `[data-search-result-key="conversation-fleet-chat-${id}"] .code-block-toggle`,
  )!
  try {
    await row.render(html, ctx)
    await settle()
    const opened = toggle(2)
    assert.ok(opened.closest('.code-block-wrap')!.querySelector('pre.code-collapsed'))
    opened.click()
    assert.equal(opened.textContent, 'collapse')
    const more = row.container.querySelector<HTMLElement>('.fleet-search-load-more')!
    await act(async () => {
      for (const type of ['pointerdown', 'pointerup']) more.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true }))
    })
    await settle()
    assert.equal(calls.length, 2)
    assert.equal(calls[1][2].before, cursor)
    assert.equal(row.container.querySelectorAll('[data-search-result-key]').length, 3)
    assert.equal(toggle(2), opened)
    assert.equal(opened.closest('.code-block-wrap')!.querySelector('pre.code-collapsed'), null)
    assert.equal(opened.textContent, 'collapse')
    assert.match(toggle(1).textContent!, /show all/)
    assert.match(toggle(3).textContent!, /show all/)
    opened.click()
    await row.render(html + '<p>incoming</p>', ctx)
    await settle()
    assert.match(toggle(2).textContent!, /show all/)
    assert.ok(toggle(2).closest('.code-block-wrap')!.querySelector('pre.code-collapsed'))
  } finally {
    await row.unmount()
  }
})

test('standalone search restores a delegate fold on result replacement and remembers its explicit close', async t => {
  const nestedRootWarnings: string[] = []
  const logError = console.error
  t.mock.method(console, 'error', (...args: unknown[]) => {
    if (String(args[0]).startsWith('Attempted to synchronously unmount a root')) nestedRootWarnings.push(String(args[0]))
    else logError(...args)
  })
  const { FleetSearchShapeUtil } = await import('../src/shapes/FleetSearchShape')
  const { EditorProvider, TldrawUiToastsProvider } = await import('tldraw')
  const editor = {
    getShapePageBounds: () => null, getSelectedShapeIds: () => [], getEditingShapeId: () => null,
    markEventAsHandled() {},
  } as any
  const util = new FleetSearchShapeUtil(editor)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const delegates = threadEvents(2).map(event => ({
    ...event, type: 'delegate', metadata: { taskId: String(event.id), message: 'Review the draft' },
  }))
  let detail = 'First result'
  calls = []
  const codeHit = { ...threadEvents(3)[2], text: ['\u0060\u0060\u0060js', lines, '\u0060\u0060\u0060'].join('\n') }
  answer = async () => [...delegates.map(event => ({ ...event, text: detail })), codeHit]
  const submit = async () => {
    const input = container.querySelector('input')!
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle()
  }
  const card = (id: number) => container.querySelector<HTMLElement>(`[data-search-result-key$="-delegate-${id}"] .lifecycle-card`)!
  try {
    await act(async () => {
      root.render(<EditorProvider editor={editor}><TldrawUiToastsProvider>
        {util.component({ id: 'shape:search', type: 'fleet-search', props: util.getDefaultProps() })}
      </TldrawUiToastsProvider></EditorProvider>)
    })
    const input = container.querySelector('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'draft')
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await submit()
    assert.equal(calls.length, 1)
    const codeHitBody = container.querySelector('[data-search-result-key$="-chat-3"]')!
    assert.ok(codeHitBody.querySelector('pre')!.textContent!.includes(lines))
    assert.equal(codeHitBody.querySelector('.code-block-toggle'), null)
    const original = card(2)
    assert.ok(original)
    original.querySelector<HTMLElement>('.lc-expand-btn')!.click()
    assert.equal(original.querySelector<HTMLElement>('.lc-more')!.style.display, '')
    assert.match(original.querySelector('.lc-more')!.textContent!, /Review the draft/)
    const originalButton = original.querySelector('.semantic-operation-collapse')
    const originalTitle = original.querySelector('.lc-title')!
    const range = document.createRange()
    range.selectNodeContents(originalTitle)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const selected = selection.toString()
    assert.ok(selected)
    await submit()
    assert.equal(card(2), original)
    assert.equal(card(2).querySelector('.semantic-operation-collapse'), originalButton)
    assert.equal(selection.toString(), selected)
    detail = 'Updated result'
    await submit()
    assert.notEqual(card(2), original)
    assert.ok(card(2).classList.contains('lc-open'))
    assert.equal(card(1).querySelector<HTMLElement>('.lc-more')!.style.display, 'none')
    await act(async () => {
      card(2).querySelector('.semantic-operation-collapse')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
    })
    detail = 'Third result'
    await submit()
    assert.equal(card(2).querySelector<HTMLElement>('.lc-more')!.style.display, 'none')
    assert.equal(calls.length, 4)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
  assert.deepEqual(nestedRootWarnings, [])
})
