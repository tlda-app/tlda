import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import React, { act, useEffect } from 'react'
import * as reactJsxRuntime from 'react/jsx-runtime'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

import { agentNameTitle, renderChatLine } from '../src/fleet/chat-render.mjs'

// Names in agent lists open their card after the list delay, not chat's 450 ms
// (c7aada44c, Skip found the cards disruptive there). Read from the source so
// these tests follow it; past it, a card that should open has, and a check that
// none opened means something.
const LIST_HOVER_MS = Number(readFileSync(new URL('../src/shapes/FleetAgentDirectoryRow.tsx', import.meta.url), 'utf8')
  .match(/export const AGENT_DIRECTORY_HOVER_SHOW_DELAY_MS = (\d+)/)[1]) + 10
import { autoDereferenceChatHtml, loadTaskReferencePreview } from '../src/fleet/reference-preview.mjs'
import { effectiveAgentMetadata } from '../src/fleet/daemon-capabilities.mjs'
import { labelsForAgent } from '../shared/fleet-labels.mjs'
import { runtimeStatusName } from '../shared/fleet-runtime-status.mjs'
import { machineOfDaemonKey } from '../shared/agent-move-target.mjs'
import * as directoryModel from '../src/shapes/FleetAgentDirectoryModel.ts'
import * as panelOrder from '../src/shapes/fleet-agent-panel-order.ts'

const readRepoFile = relPath => readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8')

function compileTsx(source, fileName = 'module.tsx') {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText
}

function extractFunctionDeclaration(source, name) {
  const ast = ts.createSourceFile('extract.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const matches = []
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      matches.push(node.getText(ast))
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.equal(matches.length, 1, `Expected unique function declaration for ${name}`)
  return matches[0]
}

function createHoverTestEnv({
  agents = [],
  tasks = [],
  skillsByAgent = {},
  taskPreviews = {},
  innerWidth = 1280,
  innerHeight = 800,
} = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://app.example.test/?project=tlda',
  })
  const { window } = dom
  Object.defineProperty(window, 'innerWidth', { value: innerWidth, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true, writable: true })

  // Track hovered element so production `:hover` guards work deterministically in JSDOM.
  let currentHoveredEl = null
  const origMatches = window.Element.prototype.matches
  window.Element.prototype.matches = function (selector) {
    if (selector === ':hover') {
      return Boolean(currentHoveredEl && (this === currentHoveredEl || this.contains(currentHoveredEl)))
    }
    return origMatches.call(this, selector)
  }

  // Deterministic bounding rects when data-rect is set on test elements or hover panes.
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.dataset?.testRect) {
      const [left, top, width, height] = this.dataset.testRect.split(',').map(Number)
      return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }
    }
    if (this.classList.contains('fleet-skill-hover-pane')) {
      const left = parseFloat(this.style.left || '20')
      const top = parseFloat(this.style.top || '44')
      const width = parseFloat(this.style.width || '260')
      const height = 180
      return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }
    }
    if (this.classList.contains('fleet-skill-hover-task-row')) {
      return { left: 26, top: 120, width: 240, height: 18, right: 266, bottom: 138, x: 26, y: 120, toJSON() {} }
    }
    return { left: 20, top: 20, width: 96, height: 20, right: 116, bottom: 40, x: 20, y: 20, toJSON() {} }
  }

  // Controlled virtual clock so 450ms show / 200ms hide timers run deterministically without real sleeps.
  let nowMs = 1_000_000
  let nextTimerId = 1
  const scheduledTimers = new Map()
  const fakeSetTimeout = (fn, delay = 0, ...args) => {
    const id = nextTimerId++
    scheduledTimers.set(id, { id, runAt: nowMs + Math.max(0, Number(delay) || 0), fn: () => fn(...args) })
    return id
  }
  const fakeClearTimeout = id => {
    scheduledTimers.delete(id)
  }
  async function flushMicrotasks() {
    for (let i = 0; i < 8; i++) {
      await Promise.resolve()
    }
  }

  async function advanceTime(ms) {
    const target = nowMs + ms
    while (true) {
      let earliest = null
      for (const entry of scheduledTimers.values()) {
        if (entry.runAt <= target && (!earliest || entry.runAt < earliest.runAt || (entry.runAt === earliest.runAt && entry.id < earliest.id))) {
          earliest = entry
        }
      }
      if (!earliest) break
      scheduledTimers.delete(earliest.id)
      nowMs = earliest.runAt
      await act(async () => {
        earliest.fn()
        await flushMicrotasks()
      })
    }
    nowMs = target
    await act(async () => {
      await flushMicrotasks()
    })
  }

  const fetchCalls = []
  const openedRecords = []
  const dragCoordinator = { isActive: false }
  let activeFleetPill = false

  const fetchFn = async url => {
    const urlStr = String(url)
    fetchCalls.push(urlStr)
    if (urlStr.startsWith('/api/education/skills/')) {
      const id = decodeURIComponent(urlStr.slice('/api/education/skills/'.length))
      const payload = skillsByAgent[id] ?? { read: [], partial: [], owed: [], dismissed: [], cards: [] }
      return { ok: true, status: 200, json: async () => payload }
    }
    if (urlStr.startsWith('/api/fleet/task-preview/')) {
      const id = decodeURIComponent(urlStr.slice('/api/fleet/task-preview/'.length))
      const payload = taskPreviews[id]
      if (!payload) return { ok: false, status: 404, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => payload }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  const fakeMainEditor = {
    id: 'editor:main',
    screenToPage: pt => ({ x: pt.x * 2, y: pt.y * 2 }),
  }
  window.__tldraw_editor__ = fakeMainEditor

  // Install globals required by React 19 + portals inside this test environment.
  const prevGlobals = new Map()
  const globalPatch = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    CustomEvent: window.CustomEvent,
  }
  for (const [k, v] of Object.entries(globalPatch)) {
    prevGlobals.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }

  const reactModule = { ...React, default: React }

  const prettyNameExports = {}
  runInNewContext(compileTsx(readRepoFile('src/shapes/PrettyName.tsx'), 'PrettyName.tsx'), {
    exports: prettyNameExports,
    require: spec => {
      if (spec === 'react/jsx-runtime') return reactJsxRuntime
      if (spec === 'react') return reactModule
      throw new Error(`Unexpected PrettyName import: ${spec}`)
    },
  })

  const moduleMap = {
    react: reactModule,
    'react/jsx-runtime': reactJsxRuntime,
    'react-dom': { createPortal },
    tldraw: {
      stopEventPropagation: e => e?.stopPropagation?.(),
    },
    '../fleet/daemon-capabilities.mjs': { effectiveAgentMetadata },
    '../fleet/fleet-data.mjs': {
      getAgents: () => agents,
      getTasks: () => tasks,
    },
    '../fleet/reference-preview.mjs': { loadTaskReferencePreview },
    '../../shared/fleet-labels.mjs': { labelsForAgent },
    '../../shared/fleet-runtime-status.mjs': { runtimeStatusName },
    '../../shared/agent-move-target.mjs': { machineOfDaemonKey },
    '../wm/viewport-coordinates': {
      clientPointToPage: (ed, pt) => ed.screenToPage(pt),
    },
    './fleet-chat-markdown-open': {
      openChatRecordReference: async (ed, point, ref) => {
        openedRecords.push({ editor: ed, point, reference: ref })
      },
    },
    './dragCoordinator': { dragCoordinator },
    './fleet-pill-transient': { hasActiveFleetPill: () => activeFleetPill },
    './FleetAgentDirectoryModel': directoryModel,
    './PrettyName': prettyNameExports,
    './shapes/PrettyName': prettyNameExports,
    './fleet-agent-panel-order.ts': panelOrder,
  }

  const vmContextBase = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    fetch: fetchFn,
    encodeURIComponent,
    Math,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Symbol,
    Promise,
    console,
  }

  const hoverCardExports = {}
  runInNewContext(compileTsx(readRepoFile('src/shapes/FleetAgentHoverCard.tsx'), 'FleetAgentHoverCard.tsx'), {
    ...vmContextBase,
    exports: hoverCardExports,
    require: spec => {
      if (spec in moduleMap) return moduleMap[spec]
      throw new Error(`Unexpected FleetAgentHoverCard import: ${spec}`)
    },
  })
  moduleMap['./FleetAgentHoverCard'] = hoverCardExports
  moduleMap['./shapes/FleetAgentHoverCard'] = hoverCardExports

  const directoryRowExports = {}
  runInNewContext(compileTsx(readRepoFile('src/shapes/FleetAgentDirectoryRow.tsx'), 'FleetAgentDirectoryRow.tsx'), {
    ...vmContextBase,
    exports: directoryRowExports,
    require: spec => {
      if (spec in moduleMap) return moduleMap[spec]
      throw new Error(`Unexpected FleetAgentDirectoryRow import: ${spec}`)
    },
  })

  const projectAgentCellDecl = extractFunctionDeclaration(readRepoFile('src/App.tsx'), 'ProjectAgentCell')
  const appCellSource = `
    import { PrettyName } from './shapes/PrettyName'
    import { useFleetAgentHoverActions } from './shapes/FleetAgentHoverCard'
    ${projectAgentCellDecl}
  `
  const appCellExports = {}
  runInNewContext(compileTsx(appCellSource, 'ProjectAgentCell.tsx'), {
    ...vmContextBase,
    exports: appCellExports,
    require: spec => {
      if (spec in moduleMap) return moduleMap[spec]
      throw new Error(`Unexpected ProjectAgentCell import: ${spec}`)
    },
  })

  // Also compile the exact chatLogEl .agent-nick hover effect from FleetChatShape.tsx.
  const chatSource = readRepoFile('src/shapes/FleetChatShape.tsx')
  const nickEffectMarker = '// Hover an agent\'s name in chat (header or inline prose) → show unified FleetAgentHoverCard.'
  const nickEffectStart = chatSource.indexOf(nickEffectMarker)
  assert.ok(nickEffectStart > 0, 'Found unified nick hover effect in FleetChatShape.tsx')
  const nickEffectEnd = chatSource.indexOf('\n  }, [chatLogEl, agentHover])', nickEffectStart)
  assert.ok(nickEffectEnd > nickEffectStart, 'Found end of unified nick hover effect in FleetChatShape.tsx')
  const nickEffectBody = chatSource.slice(nickEffectStart, nickEffectEnd + '\n  }, [chatLogEl, agentHover])'.length)

  const chatHarnessExports = {}
  const chatHarnessSource = `
    import React, { useEffect, useRef } from 'react'
    import { dragCoordinator } from './dragCoordinator'
    import { hasActiveFleetPill } from './fleet-pill-transient'
    import { FleetAgentHoverHost, useFleetAgentHoverActions } from './FleetAgentHoverCard'
    export function ChatLogNickHarness({ html, agents }: { html: string; agents: any[] }) {
      const [chatLogEl, setChatLogEl] = React.useState<HTMLDivElement | null>(null)
      const agentById = React.useMemo(() => new Map(agents.map((a: any) => [a.id, a])), [agents])
      const agentHover = useFleetAgentHoverActions()
      const agentByIdRef = useRef(agentById)
      useEffect(() => {
        agentByIdRef.current = agentById
      }, [agentById])
      ${nickEffectBody}
      return (
        <div className="fleet-chat-shape">
          <div ref={setChatLogEl} className="chat-log-test" dangerouslySetInnerHTML={{ __html: html }} />
          <FleetAgentHoverHost />
        </div>
      )
    }
  `
  runInNewContext(compileTsx(chatHarnessSource, 'ChatLogNickHarness.tsx'), {
    ...vmContextBase,
    exports: chatHarnessExports,
    require: spec => {
      if (spec in moduleMap) return moduleMap[spec]
      throw new Error(`Unexpected ChatLogNickHarness import: ${spec}`)
    },
  })

  const rootEl = window.document.getElementById('root')
  const root = createRoot(rootEl)

  async function render(element) {
    await act(async () => {
      root.render(element)
      await flushMicrotasks()
    })
  }

  async function hoverEnter(el, relatedTarget = currentHoveredEl) {
    const fromEl = relatedTarget !== undefined ? relatedTarget : currentHoveredEl
    currentHoveredEl = el
    await act(async () => {
      if (fromEl && fromEl !== el) {
        fromEl.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, cancelable: true, relatedTarget: el }))
      }
      el.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, cancelable: true, relatedTarget: fromEl }))
      await flushMicrotasks()
    })
  }

  async function hoverLeave(el, relatedTarget = null) {
    currentHoveredEl = relatedTarget
    await act(async () => {
      el.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, cancelable: true, relatedTarget }))
      if (relatedTarget && relatedTarget !== el) {
        relatedTarget.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, cancelable: true, relatedTarget: el }))
      }
      await flushMicrotasks()
    })
  }

  async function pointerDown(el, button = 0) {
    await act(async () => {
      const ev = new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button })
      Object.defineProperty(ev, 'pointerId', { value: 1 })
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' })
      el.dispatchEvent(ev)
      await flushMicrotasks()
    })
  }

  async function click(el, button = 0) {
    await act(async () => {
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button }))
      await flushMicrotasks()
    })
  }

  async function cleanup() {
    await act(async () => {
      hoverCardExports.useFleetAgentHoverActions().dismiss()
      root.unmount()
      await flushMicrotasks()
    })
    for (const [k, desc] of prevGlobals.entries()) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    window.close()
  }

  return {
    window,
    document: window.document,
    render,
    advanceTime,
    hoverEnter,
    hoverLeave,
    pointerDown,
    click,
    setHoveredElement: el => { currentHoveredEl = el },
    setActiveFleetPill: next => { activeFleetPill = next },
    dragCoordinator,
    fetchCalls,
    openedRecords,
    fakeMainEditor,
    FleetAgentHoverHost: hoverCardExports.FleetAgentHoverHost,
    FleetAgentHoverCard: hoverCardExports.FleetAgentHoverCard,
    useFleetAgentHoverActions: hoverCardExports.useFleetAgentHoverActions,
    FleetAgentDirectoryNameColumn: directoryRowExports.FleetAgentDirectoryNameColumn,
    ProjectAgentCell: appCellExports.ProjectAgentCell,
    ChatLogNickHarness: chatHarnessExports.ChatLogNickHarness,
    cleanup,
  }
}

test('chat-render emits zero native title tooltips on agent nicks and records rotated names on data-agent-now', () => {
  const ctx = {
    agentLabel: id => (id === 'fleet:writer1' ? 'app-writer-oak' : id === 'fleet:lead1' ? 'app-lead-carbon' : 'skip'),
    agentExactName: id => (id === 'fleet:writer1' ? 'app-writer-oak' : id === 'fleet:lead1' ? 'app-lead-carbon' : 'skip'),
    agentSpawnOptions: () => 'effort: xhigh · permission: app-dev',
    agentLaunchWarnings: () => [],
    getNickClass: () => 'nick-agent-2',
    isHumanId: id => id === 'fleet:skip',
    getAgents: () => [
      { id: 'fleet:writer1', friendly_name: 'app-writer-oak' },
      { id: 'fleet:lead1', friendly_name: 'app-lead-carbon' },
      { id: 'fleet:skip', friendly_name: 'skip', human: true },
    ],
    getTasks: () => [],
    renderMarkdown: text => `<p>${text}</p>`,
  }

  assert.equal(agentNameTitle('fleet:writer1', ctx), '')
  assert.equal(agentNameTitle('fleet:writer1', ctx, 'now: app-writer-oak · fleet:writer1'), '')

  const rotatedLineHtml = renderChatLine(
    {
      _dbId: 10507200,
      type: 'chat',
      from: 'fleet:writer1',
      fromName: 'old-writer',
      fromNameNow: 'app-writer-oak',
      recipients: ['fleet:lead1'],
      toNames: ['old-lead'],
      toNamesNow: ['app-lead-carbon'],
      text: 'Status update',
      timestamp: '2026-11-15T09:00:00.000Z',
    },
    ctx,
  )

  assert.doesNotMatch(rotatedLineHtml, /Last launched with:/, 'No duplicate effort tooltip in chat HTML')
  const frag = new JSDOM(rotatedLineHtml).window.document
  const nicks = [...frag.querySelectorAll('.agent-nick')]
  assert.equal(nicks.length, 2, 'Positive control: sender and recipient nicks both rendered')
  for (const nick of nicks) {
    assert.equal(nick.getAttribute('title'), null, 'Zero native title attributes on .agent-nick')
  }
  assert.equal(nicks[0].dataset.agentId, 'fleet:writer1')
  assert.equal(nicks[0].textContent.trim(), 'old-writer')
  assert.equal(nicks[0].dataset.agentNow, 'app-writer-oak')
  assert.equal(nicks[1].dataset.agentId, 'fleet:lead1')
  assert.equal(nicks[1].textContent.trim(), 'old-lead')
  assert.equal(nicks[1].dataset.agentNow, 'app-lead-carbon')

  // Unrotated names omit data-agent-now cleanly.
  const currentLineHtml = renderChatLine(
    {
      _dbId: 10507201,
      type: 'chat',
      from: 'fleet:writer1',
      fromName: 'app-writer-oak',
      recipients: ['fleet:skip'],
      text: 'Current name',
      timestamp: '2026-11-15T09:01:00.000Z',
    },
    ctx,
  )
  const currentFrag = new JSDOM(currentLineHtml).window.document
  const currentSender = currentFrag.querySelector('.agent-nick')
  assert.equal(currentSender.dataset.agentNow, undefined)
  assert.equal(currentSender.getAttribute('title'), null)
})

test('one shared FleetAgentHoverCard renders unified metadata across chat header, inline chat prose, Agents panel row, and App project picker cell', async () => {
  const nowIso = new Date(Date.now() - 120_000).toISOString()
  const agents = [
    {
      id: 'fleet:writer1',
      friendly_name: 'app-writer-oak',
      route_daemon_key: 'mini:testing',
      project: 'tlda',
      labels: ['fleet:writer1', 'app-writer-oak', 'awake', 'project:tlda', 'writer', 'batch-2'],
      model: 'gpt-5.4',
      last_active: nowIso,
      runtime_status: { kind: 'ai', status: 'awake', activity: 'working' },
      metadata: {
        model: 'gpt-5.4',
        effort: 'xhigh',
        permissionGrant: 'app-dev',
        activityDelivery: { sent: 12, dropped: 2, dropReason: 'backpressure' },
      },
    },
    {
      id: 'fleet:peer2',
      friendly_name: 'app-point-astra',
      route_daemon_key: 'air:testing',
      cwd: '/Users/skip/work/tlda',
      labels: ['fleet:peer2', 'app-point-astra', 'hibernating', 'reviewer'],
      model: 'claude-opus-4-6',
      last_active: nowIso,
      runtime_status: { kind: 'ai', status: 'hibernating' },
      metadata: {
        effort: 'high',
      },
    },
    {
      id: 'fleet:skip',
      friendly_name: 'skip',
      human: true,
      last_seen: nowIso,
      runtime_status: { kind: 'human', status: 'here' },
    },
  ]

  const spawnModels = [
    { alias: 'gpt-5.4', description: 'GPT-5.4' },
    { alias: 'claude-opus-4-6', description: 'Opus 4.6' },
  ]

  const env = createHoverTestEnv({
    agents,
    skillsByAgent: {
      'fleet:writer1': {
        read: ['verification-before-completion'],
        partial: [{ skill: 'talking-to-people', percent: 60 }],
        owed: [{ skill: 'dont-vomit', scope: 'turn', trigger: null }],
        dismissed: [{ skill: 'reviewer', reason: 'implementing', scope: 'turn', trigger: null }],
        cards: [{ drill: 'scope-check', gradient: 'oriented', pass: true }],
      },
      'fleet:peer2': { read: [], partial: [], owed: [], dismissed: [], cards: [] },
    },
  })

  try {
    const ctx = {
      agentLabel: id => agents.find(a => a.id === id)?.friendly_name || id,
      agentExactName: id => agents.find(a => a.id === id)?.friendly_name || id,
      agentSpawnOptions: () => 'effort: xhigh',
      agentLaunchWarnings: () => [],
      getNickClass: () => 'nick-agent-1',
      isHumanId: id => id === 'fleet:skip',
      getAgents: () => agents,
      getTasks: () => [],
      renderMarkdown: text =>
        autoDereferenceChatHtml(`<p>${text}</p>`, {
          agents,
          getNickClass: () => 'nick-agent-3',
        }),
    }

    const chatHtml = renderChatLine(
      {
        _dbId: 10507222,
        type: 'chat',
        from: 'fleet:writer1',
        fromName: 'old-writer',
        fromNameNow: 'app-writer-oak',
        recipients: ['fleet:skip'],
        text: 'Coordinating with <code>app-point-astra</code> on hover.',
        timestamp: nowIso,
      },
      ctx,
    )

    const writerRow = directoryModel.toFleetAgentDirectoryRow(agents[0], false, { spawnModels })
    const humanRow = directoryModel.toFleetAgentDirectoryRow(agents[2], false, { spawnModels })

    function UnifiedSurfacesHarness() {
      const hoverActions = env.useFleetAgentHoverActions()
      useEffect(() => {
        hoverActions.setSpawnModels(spawnModels)
      }, [hoverActions])
      return React.createElement(
        'div',
        null,
        React.createElement(env.ChatLogNickHarness, { html: chatHtml, agents }),
        React.createElement(
          'div',
          { className: 'agents-panel-test' },
          React.createElement(env.FleetAgentDirectoryNameColumn, { row: writerRow }),
          React.createElement(env.FleetAgentDirectoryNameColumn, { row: humanRow }),
          React.createElement(env.FleetAgentHoverHost, null),
        ),
        React.createElement(
          'div',
          { className: 'picker-test' },
          React.createElement(env.ProjectAgentCell, {
            rows: [writerRow],
            selectedAgentId: null,
            onSelectAgent: () => {},
          }),
          React.createElement(env.FleetAgentHoverHost, null),
        ),
      )
    }

    await env.render(React.createElement(UnifiedSurfacesHarness))

    const headerNick = env.document.querySelector('.chat-nick .agent-nick[data-agent-id="fleet:writer1"]')
    const inlineNick = env.document.querySelector('.message-body .agent-nick[data-agent-id="fleet:peer2"]')
    const directoryPills = env.document.querySelectorAll('.agents-panel-test .fleet-agents-col-name')
    const directoryWriterPill = directoryPills[0]
    const directoryHumanPill = directoryPills[1]
    const pickerAgentPill = env.document.querySelector('.picker-test .project-index-agent')

    assert.ok(headerNick && inlineNick && directoryWriterPill && directoryHumanPill && pickerAgentPill)

    // Zero native title attributes on any of the four agent surfaces.
    for (const el of [headerNick, inlineNick, directoryWriterPill, directoryHumanPill, pickerAgentPill]) {
      assert.equal(el.getAttribute('title'), null)
    }

    // 1. Hover chat header .agent-nick (with rotated historical name).
    await env.hoverEnter(headerNick)
    await env.advanceTime(460)

    let panes = env.document.querySelectorAll('.fleet-skill-hover-pane')
    assert.equal(panes.length, 1, 'Exactly one hover card renders despite 3 mounted FleetAgentHoverHosts')
    const cardText1 = panes[0].textContent
    assert.match(cardText1, /old-writer \(fleet:writer1\) · now app-writer-oak/)
    assert.match(cardText1, /status: awake · seen /)
    assert.match(cardText1, /machine: mini · project: tlda/)
    assert.match(cardText1, /labels: writer · batch-2/)
    assert.match(cardText1, /model: GPT-5\.4/)
    assert.match(cardText1, /options: xhigh effort · permission: app-dev/)
    // Effort appears once in the unified card and nowhere else.
    assert.equal((cardText1.match(/effort/g) || []).length, 1)
    assert.match(cardText1, /drills \(1\)/)
    assert.match(cardText1, /skills owed \(1\)/)
    assert.match(cardText1, /skills partial \(1\)/)
    assert.match(cardText1, /skills dismissed \(1\)/)
    assert.match(cardText1, /skills read \(1\)/)

    // 2. Move directly to inline prose .agent-nick: replaces the single hover card cleanly and never opens .chip-hover-popover.
    await env.hoverEnter(inlineNick)
    await env.advanceTime(460)

    panes = env.document.querySelectorAll('.fleet-skill-hover-pane')
    assert.equal(panes.length, 1, 'Still only one hover card on screen')
    assert.equal(env.document.querySelector('.chip-hover-popover'), null, 'Inline agent nick never opens ReferencePreviewPane')
    assert.match(panes[0].textContent, /app-point-astra \(fleet:peer2\)/)
    assert.match(panes[0].textContent, /status: hibernating · seen /)
    assert.match(panes[0].textContent, /machine: air · cwd: tlda/)
    assert.match(panes[0].textContent, /labels: reviewer/)
    assert.match(panes[0].textContent, /model: Opus 4\.6/)
    assert.match(panes[0].textContent, /options: high effort/)
    assert.match(panes[0].textContent, /no skill activity yet/)

    // 3. Move to Agents panel directory row pill: same single card component and metadata.
    await env.hoverEnter(directoryWriterPill)
    await env.advanceTime(LIST_HOVER_MS)

    panes = env.document.querySelectorAll('.fleet-skill-hover-pane')
    assert.equal(panes.length, 1)
    assert.match(panes[0].textContent, /app-writer-oak \(fleet:writer1\)/)
    assert.match(panes[0].textContent, /model: GPT-5\.4/)
    assert.match(panes[0].textContent, /options: xhigh effort · permission: app-dev/)

    // 4. Move to App.tsx ProjectAgentCell pill: same single card component.
    await env.hoverEnter(pickerAgentPill)
    await env.advanceTime(460)

    panes = env.document.querySelectorAll('.fleet-skill-hover-pane')
    assert.equal(panes.length, 1)
    assert.equal(panes[0].dataset.agentHoverId, 'fleet:writer1')

    // 5. Human principal row omits agent-only model/options and skips /api/education/skills fetch.
    await env.hoverEnter(directoryHumanPill)
    await env.advanceTime(LIST_HOVER_MS)

    panes = env.document.querySelectorAll('.fleet-skill-hover-pane')
    assert.equal(panes.length, 1)
    assert.match(panes[0].textContent, /skip \(fleet:skip\)/)
    assert.match(panes[0].textContent, /status: here · seen /)
    assert.doesNotMatch(panes[0].textContent, /model:/)
    assert.doesNotMatch(panes[0].textContent, /options:/)
    assert.equal(
      env.fetchCalls.some(url => url.includes('fleet%3Askip') || url.includes('fleet:skip')),
      false,
      'Human principal does not fetch /api/education/skills',
    )
  } finally {
    await env.cleanup()
  }
})

test('FleetAgentHoverCard lists all 5+ active tasks without truncation, previews tasks via loadTaskReferencePreview beside the card, keeps both open across popover transition, and opens task record on primary click only', async () => {
  const agents = [
    {
      id: 'fleet:lead1',
      friendly_name: 'app-lead-carbon',
      model: 'gpt-5.4',
      runtime_status: { kind: 'ai', status: 'awake' },
      metadata: { effort: 'xhigh' },
    },
  ]
  const tasks = [
    { id: 'fleet:task-001', agent: 'fleet:lead1', status: 'in_progress', description: 'First active task\nwith newline' },
    { id: 'fleet:task-002', agent: 'fleet:lead1', status: 'pending', description: 'Second active task' },
    { id: 'fleet:task-003', agent: 'fleet:lead1', status: 'in_progress', description: 'Third active task' },
    { id: 'fleet:task-004', agent: 'fleet:lead1', status: 'pending', description: 'Fourth active task beyond old slice(0, 3)' },
    { id: 'fleet:task-005', agent: 'fleet:lead1', status: 'in_progress', description: 'Fifth active task also visible' },
    { id: 'fleet:task-done', agent: 'fleet:lead1', status: 'done', description: 'Completed task must not appear' },
    { id: 'fleet:task-retracted', agent: 'fleet:lead1', status: 'retracted', description: 'Retracted task must not appear' },
  ]

  const env = createHoverTestEnv({
    agents,
    tasks,
    taskPreviews: {
      'fleet:task-004': {
        task: {
          id: 'fleet:task-004',
          status: 'pending',
          agent: 'fleet:lead1',
          description: 'Fourth active task beyond old slice(0, 3)',
        },
        brief: 'Consolidate agent hover cards cleanly across chat and directory rows.',
        latestReport: {
          id: 10507999,
          type: 'report',
          from: 'fleet:lead1',
          text: 'Implemented nested loadTaskReferencePreview popover.',
        },
      },
    },
    innerWidth: 1200,
    innerHeight: 800,
  })

  try {
    const row = directoryModel.toFleetAgentDirectoryRow(agents[0], false)
    await env.render(
      React.createElement(
        'div',
        null,
        React.createElement(env.FleetAgentDirectoryNameColumn, { row }),
        React.createElement(env.FleetAgentHoverHost, null),
      ),
    )

    const pill = env.document.querySelector('.fleet-agents-col-name')
    await env.hoverEnter(pill)
    await env.advanceTime(LIST_HOVER_MS)

    const card = env.document.querySelector('.fleet-skill-hover-pane')
    assert.ok(card)
    assert.match(card.textContent, /active tasks \(5\)/)

    const taskRows = [...card.querySelectorAll('.fleet-skill-hover-task-row')]
    assert.equal(taskRows.length, 5, 'All 5 active tasks render with zero .slice(0, 3) truncation')
    assert.deepEqual(
      taskRows.map(r => r.dataset.taskId),
      ['fleet:task-001', 'fleet:task-002', 'fleet:task-003', 'fleet:task-004', 'fleet:task-005'],
    )
    assert.equal(taskRows[0].textContent, 'fleet:task-001: First active task with newline')
    assert.doesNotMatch(card.textContent, /fleet:task-done|fleet:task-retracted/)

    // Hover task 4 inside FleetAgentHoverCard -> opens nested .chip-hover-popover via loadTaskReferencePreview.
    const fourthRow = taskRows[3]
    await env.hoverEnter(fourthRow, card)
    await env.advanceTime(10)

    let nested = env.document.querySelector('.chip-hover-popover.fleet-agent-task-hover-popover')
    assert.ok(nested, 'Nested task preview popover mounted')
    assert.equal(nested.dataset.taskPreviewId, 'fleet:task-004')
    assert.match(nested.textContent, /Task fleet:task-004 · pending · app-lead-carbon/)
    assert.match(nested.textContent, /Fourth active task beyond old slice\(0, 3\)/)
    assert.match(nested.textContent, /Consolidate agent hover cards cleanly across chat and directory rows\./)
    assert.match(nested.textContent, /Latest report #10507999 from app-lead-carbon/)
    assert.match(nested.textContent, /Implemented nested loadTaskReferencePreview popover\./)

    // Positioned to the right of FleetAgentHoverCard when viewport has space (280 + 340 <= 1200).
    const cardBounds = card.getBoundingClientRect()
    assert.ok(parseFloat(nested.style.left) >= cardBounds.right, 'Nested popover placed to the right of agent hover card')

    // Moving pointer across the small gap from FleetAgentHoverCard into the nested .chip-hover-popover keeps BOTH open.
    await env.hoverLeave(fourthRow, env.document.body)
    await env.hoverLeave(card, env.document.body)
    await env.advanceTime(40)
    await env.hoverEnter(nested, env.document.body)
    await env.advanceTime(300)

    assert.ok(env.document.querySelector('.fleet-skill-hover-pane'), 'Parent agent hover card stays open while inside nested task popover')
    assert.ok(env.document.querySelector('.fleet-agent-task-hover-popover'), 'Nested task popover stays open while hovered')

    // Moving pointer out of BOTH closes both cleanly after the short hide delay.
    await env.hoverLeave(nested, env.document.body)
    await env.advanceTime(250)
    assert.equal(env.document.querySelector('.fleet-agent-task-hover-popover'), null)
    assert.equal(env.document.querySelector('.fleet-skill-hover-pane'), null)

    // Near right viewport edge (cardRight + 340 > innerWidth), nested popover flips cleanly to the left of FleetAgentHoverCard.
    env.window.innerWidth = 560
    pill.dataset.testRect = '290,20,90,20'
    await env.hoverEnter(pill)
    await env.advanceTime(LIST_HOVER_MS)
    const rightEdgeCard = env.document.querySelector('.fleet-skill-hover-pane')
    assert.ok(rightEdgeCard)
    const reopenedFourthRow = rightEdgeCard.querySelector('[data-task-id="fleet:task-004"]')
    await env.hoverEnter(reopenedFourthRow, rightEdgeCard)
    await env.advanceTime(10)

    nested = env.document.querySelector('.fleet-agent-task-hover-popover')
    assert.ok(nested)
    assert.ok(
      parseFloat(nested.style.left) < rightEdgeCard.getBoundingClientRect().left,
      'Nested popover flips to the left when right side lacks 340px viewport room',
    )

    // Secondary click (button === 2) on a task row does NOT open record or close card.
    await env.click(reopenedFourthRow, 2)
    assert.equal(env.openedRecords.length, 0)
    assert.ok(env.document.querySelector('.fleet-skill-hover-pane'))

    // Primary click (button === 0) opens record via openChatRecordReference and closes both popovers.
    await env.click(reopenedFourthRow, 0)
    assert.equal(env.openedRecords.length, 1)
    assert.equal(env.openedRecords[0].editor, env.fakeMainEditor)
    assert.equal(env.openedRecords[0].reference, 'fleet:task-004')
    assert.equal(env.document.querySelector('.fleet-skill-hover-pane'), null)
    assert.equal(env.document.querySelector('.fleet-agent-task-hover-popover'), null)
  } finally {
    await env.cleanup()
  }
})

test('agent hover suppresses during drags and dismisses immediately on pointerdown without blocking primary click, drag, or right-click', async () => {
  const agents = [
    {
      id: 'fleet:writer1',
      friendly_name: 'app-writer-oak',
      model: 'gpt-5.4',
      runtime_status: { kind: 'ai', status: 'awake' },
    },
  ]
  const env = createHoverTestEnv({ agents })

  try {
    const row = directoryModel.toFleetAgentDirectoryRow(agents[0], false)
    const pointerDownButtons = []
    await env.render(
      React.createElement(
        'div',
        null,
        React.createElement(env.FleetAgentDirectoryNameColumn, {
          row,
          onAgentPointerDown: e => {
            pointerDownButtons.push(e.button)
          },
        }),
        React.createElement(env.FleetAgentHoverHost, null),
      ),
    )

    const pill = env.document.querySelector('.fleet-agents-col-name')

    // Suppressed when dragCoordinator.isActive is true.
    env.dragCoordinator.isActive = true
    await env.hoverEnter(pill, null)
    await env.advanceTime(LIST_HOVER_MS)
    assert.equal(env.document.querySelector('.fleet-skill-hover-pane'), null)
    await env.hoverLeave(pill, null)
    env.dragCoordinator.isActive = false

    // Suppressed when a transient fleet pill is active.
    env.setActiveFleetPill(true)
    await env.hoverEnter(pill, null)
    await env.advanceTime(LIST_HOVER_MS)
    assert.equal(env.document.querySelector('.fleet-skill-hover-pane'), null)
    await env.hoverLeave(pill, null)
    env.setActiveFleetPill(false)

    // Positive control: opens when no drag is active, then dismisses synchronously on pointerdown (both primary and secondary).
    await env.hoverEnter(pill, null)
    await env.advanceTime(LIST_HOVER_MS)
    assert.ok(env.document.querySelector('.fleet-skill-hover-pane'))

    await env.pointerDown(pill, 2)
    assert.equal(env.document.querySelector('.fleet-skill-hover-pane'), null, 'Right-click pointerdown dismisses hover immediately')
    assert.deepEqual(pointerDownButtons, [2], 'Row pointerdown handler still receives event cleanly')
    await env.hoverLeave(pill, null)

    // Pending show timer is also cancelled immediately if pointerdown happens before the list delay elapses.
    await env.hoverEnter(pill, null)
    await env.advanceTime(100)
    await env.pointerDown(pill, 0)
    await env.advanceTime(LIST_HOVER_MS)
    assert.equal(env.document.querySelector('.fleet-skill-hover-pane'), null, 'Pointerdown cancels pending show timer')
    assert.deepEqual(pointerDownButtons, [2, 0])

    // Negative constraints check on FleetAgentHoverCard.tsx: no App updated pill, no Message this agent button, no custom task preview fetch bypassing loadTaskReferencePreview.
    const hoverCardSrc = readRepoFile('src/shapes/FleetAgentHoverCard.tsx')
    assert.doesNotMatch(hoverCardSrc, /App updated|Message this agent/)
    assert.match(hoverCardSrc, /loadTaskReferencePreview/)
    assert.doesNotMatch(hoverCardSrc, /\.slice\(0,\s*3\)/)
  } finally {
    await env.cleanup()
  }
})
