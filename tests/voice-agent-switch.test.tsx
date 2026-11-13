import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import type { ComposerVoiceTargetSnapshot } from '../src/shapes/ComposerField'

function activeHandles(): unknown[] {
  const proc = process as NodeJS.Process & { _getActiveHandles?: () => unknown[] }
  return proc._getActiveHandles ? proc._getActiveHandles() : []
}

function closeNewMessagePorts(before: Set<unknown>) {
  for (const handle of activeHandles()) {
    if (!before.has(handle) && typeof handle === 'object' && handle !== null && handle.constructor.name === 'MessagePort') {
      ;(handle as { close(): void }).close()
    }
  }
}

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
    url: 'https://tlda.test/?pw=1',
    pretendToBeVisual: true,
  })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'testing',
      database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
      store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
      licenseKey: '',
    },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
      sendBeacon: () => true,
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
    },
  })
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    configurable: true,
    value: class {
      postMessage() {}
      close() {}
      addEventListener() {}
      removeEventListener() {}
    },
  })
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    timer.unref?.()
    return timer
  }) as typeof setInterval
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch
  return dom
}

class InertSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 1
  bufferedAmount = 0
  sent: string[] = []
  send(payload: string) {
    if (typeof payload === 'string') this.sent.push(payload)
  }
  close() {
    this.readyState = 3
  }
}

test('inbox thread remount while recording retargets voice to the new agent without focusing or toggling mic, and does not steal an already-active target', async () => {
  const handlesBefore = new Set(activeHandles())
  const dom = installBrowserGlobals()
  Object.assign(globalThis, { WebSocket: InertSocket })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { ChatComposer } = await import('../src/shapes/ChatComposer')
  const { getComposerDraft } = await import('../src/stores/composerDraftStore')
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceAccumulator, enterVoiceSink, getActiveVoiceTextarea, hasActiveVoiceTarget } = voice

  const root = createRoot(document.getElementById('root')!)
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const ws = new InertSocket()
    __test.setRelaySocket(ws)

    // 1. Mount Inbox thread A composer and start dictating into it.
    await act(async () => {
      root.render(createElement('div', null,
        createElement(ChatComposer, {
          key: 'inbox:agent-a',
          sendTargets: ['fleet:agent-a'],
          agentNames: { 'fleet:agent-a': 'alpha-agent' },
          draftKey: 'chat:inbox:agent-a',
          isTouchDevice: true,
          onSend: () => true,
        }),
      ))
    })
    const taA = document.querySelector('textarea')!
    assert.equal(getActiveVoiceTextarea(), taA, 'mounted chat composer claims targetless recording on mount')
    assert.notEqual(document.activeElement, taA, 'auto-claiming voice target on touch device must not focus textarea or pop keyboard')
    assert.deepEqual(__test.state().activeTargetTargets, ['fleet:agent-a'])
    assert.equal(__test.state().targetLabel, 'alpha-agent')
    assert.equal(__test.state().hasRoute, true)

    const epochA = __test.state().speechEpoch
    // Emit a multi-word interim so trickle words are still pending when switching threads.
    __test.deepgramMessage({ type: 'transcript', epoch: epochA, text: 'hello alpha pending words', is_final: false })
    assert.equal(taA.value, 'hello')

    // 2. Switch Inbox thread from agent-a to agent-b (unmounts thread A composer, mounts thread B composer without focus).
    await act(async () => {
      root.render(createElement('div', null,
        createElement(ChatComposer, {
          key: 'inbox:agent-b',
          sendTargets: ['fleet:agent-b'],
          agentNames: { 'fleet:agent-b': 'bravo-agent' },
          draftKey: 'chat:inbox:agent-b',
          isTouchDevice: true,
          onSend: () => true,
        }),
      ))
    })
    const taB = document.querySelector('textarea')!
    assert.notEqual(taB, taA)
    assert.equal(
      getComposerDraft('chat:inbox:agent-a'),
      'hello alpha pending words',
      'pending trickle words for thread A must be flushed into thread A draft before unmount',
    )
    assert.equal(__test.state().recording, true, 'switching inbox threads must keep recording active')
    assert.equal(getActiveVoiceTextarea(), taB, 'newly mounted thread B composer must claim voice target while recording')
    assert.notEqual(document.activeElement, taB, 'switching inbox threads while recording must not focus textarea')
    assert.deepEqual(__test.state().activeTargetTargets, ['fleet:agent-b'])
    assert.equal(__test.state().targetLabel, 'bravo-agent')
    assert.equal(__test.state().hasRoute, true)

    const epochB = __test.state().speechEpoch
    assert.ok(epochB > epochA, 'switching threads must advance speech epoch')

    // Stale final from thread A's epoch must not land in thread B.
    __test.deepgramMessage({ type: 'transcript', epoch: epochA, text: 'hello alpha pending words', is_final: true, speech_final: true })
    assert.equal(taB.value, '')

    // New speech under epochB lands in thread B without toggling the mic.
    __test.deepgramMessage({ type: 'transcript', epoch: epochB, text: 'message for bravo', is_final: true, speech_final: true })
    assert.equal(taB.value, 'message for bravo')

    // 3. Multi-panel guard: mounting a second ChatComposer while taB already owns voice must NOT steal _activeTextarea.
    await act(async () => {
      root.render(createElement('div', null,
        createElement(ChatComposer, {
          key: 'inbox:agent-b',
          sendTargets: ['fleet:agent-b'],
          agentNames: { 'fleet:agent-b': 'bravo-agent' },
          draftKey: 'chat:inbox:agent-b',
          isTouchDevice: true,
          onSend: () => true,
        }),
        createElement(ChatComposer, {
          key: 'canvas:agent-c',
          sendTargets: ['fleet:agent-c'],
          agentNames: { 'fleet:agent-c': 'charlie-agent' },
          draftKey: 'chat:canvas:agent-c',
          isTouchDevice: true,
          onSend: () => true,
        }),
      ))
    })
    assert.equal(getActiveVoiceTextarea(), taB, 'mounting a second panel must not steal an already-connected voice target')
    assert.deepEqual(__test.state().activeTargetTargets, ['fleet:agent-b'])

    // 4. Accumulator / <nowhere> guard: mounting a ChatComposer while a note accumulator or <nowhere> dump is active must not steal it.
    await act(async () => {
      root.render(createElement('div', null))
    })
    assert.equal(hasActiveVoiceTarget(), false)
    setVoiceAccumulator({
      label: 'note',
      getCursor: () => 0,
      applyEdit: () => {},
    })
    __test.setRecording(true)
    await act(async () => {
      root.render(createElement(ChatComposer, {
        key: 'inbox:agent-d',
        sendTargets: ['fleet:agent-d'],
        agentNames: { 'fleet:agent-d': 'delta-agent' },
        draftKey: 'chat:inbox:agent-d',
        isTouchDevice: true,
        onSend: () => true,
      }))
    })
    assert.equal(getActiveVoiceTextarea(), null, 'mounting a chat composer must not steal voice from an active note accumulator')
    assert.equal(__test.state().targetLabel, 'note')

    enterVoiceSink()
    assert.equal(__test.state().targetLabel, '<nowhere>')
    await act(async () => {
      root.render(createElement(ChatComposer, {
        key: 'inbox:agent-e',
        sendTargets: ['fleet:agent-e'],
        agentNames: { 'fleet:agent-e': 'echo-agent' },
        draftKey: 'chat:inbox:agent-e',
        isTouchDevice: true,
        onSend: () => true,
      }))
    })
    assert.equal(getActiveVoiceTextarea(), null, 'mounting a chat composer must not override an explicit <nowhere> dump')
  } finally {
    __test.setRecording(false)
    await act(async () => root.unmount())
    dom.window.close()
    closeNewMessagePorts(handlesBefore)
  }
})

test('in-place sendTargets switch on an active composer updates live voiceTargetSnapshotRef, HUD target, and speech epoch without toggling mic', async () => {
  const handlesBefore = new Set(activeHandles())
  const dom = installBrowserGlobals()
  Object.assign(globalThis, { WebSocket: InertSocket })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { ChatComposer } = await import('../src/shapes/ChatComposer')
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget } = voice

  const root = createRoot(document.getElementById('root')!)
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    const ws = new InertSocket()
    __test.setRelaySocket(ws)

    const snapshotRef: { current: (() => ComposerVoiceTargetSnapshot) | null } = { current: null }
    const sent: Array<{ text: string; targets: string[] }> = []

    await act(async () => {
      root.render(createElement(ChatComposer, {
        sendTargets: ['fleet:agent-a'],
        agentNames: { 'fleet:agent-a': 'alpha-agent', 'fleet:agent-b': 'bravo-agent' },
        voiceTargetSnapshotRef: snapshotRef,
        draftKey: 'chat:index',
        isTouchDevice: true,
        onSend: (text: string, targets: string[]) => {
          sent.push({ text, targets })
          return true
        },
      }))
    })

    const ta = document.querySelector('textarea')!
    // Simulate FleetChatShape.toggleComposerVoice(): focus + setVoiceTarget via composerVoiceTargetSnapshotRef + start recording.
    ta.focus()
    setVoiceTarget(ta, snapshotRef.current?.() ?? undefined)
    __test.setRecording(true)

    assert.deepEqual(__test.state().activeTargetTargets, ['fleet:agent-a'])
    assert.equal(__test.state().targetLabel, 'alpha-agent')
    const epochA = __test.state().speechEpoch

    // Focusing the same textarea again with the same sendTargets must NOT advance epoch.
    setVoiceTarget(ta, snapshotRef.current?.() ?? undefined)
    assert.equal(__test.state().speechEpoch, epochA, 're-focusing same textarea with same recipient must not reset speech epoch')

    // Start speaking to agent-a (with pending trickle words), then clear draft or switch recipient in-place to agent-b.
    __test.deepgramMessage({ type: 'transcript', epoch: epochA, text: 'first agent words', is_final: false })
    assert.equal(ta.value, 'first')

    // Switch recipient in-place on the same ChatComposer (e.g. picking another agent on the Index page or changing DM filter).
    await act(async () => {
      root.render(createElement(ChatComposer, {
        sendTargets: ['fleet:agent-b'],
        agentNames: { 'fleet:agent-a': 'alpha-agent', 'fleet:agent-b': 'bravo-agent' },
        voiceTargetSnapshotRef: snapshotRef,
        draftKey: 'chat:index',
        isTouchDevice: true,
        onSend: (text: string, targets: string[]) => {
          sent.push({ text, targets })
          return true
        },
      }))
    })

    // Pending trickle words were flushed before the epoch reset, and live handle now points to agent-b.
    assert.equal(ta.value, 'first agent words')
    assert.deepEqual(__test.state().activeTargetTargets, ['fleet:agent-b'], 'live handle must reflect new sendTargets without re-toggling mic')
    assert.equal(__test.state().targetLabel, 'bravo-agent', 'HUD target label must update immediately to new agent')
    const epochB = __test.state().speechEpoch
    assert.ok(epochB > epochA, 'changing sendTargets on active textarea must advance speech epoch')

    // Clear composer for fresh message to agent-b and dictate under epochB.
    ta.value = ''
    ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    const epochAfterClear = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch: epochAfterClear, text: 'hello bravo send', is_final: true, speech_final: true })
    assert.deepEqual(sent, [{ text: 'hello bravo', targets: ['fleet:agent-b'] }])
  } finally {
    __test.setRecording(false)
    await act(async () => root.unmount())
    dom.window.close()
    closeNewMessagePorts(handlesBefore)
  }
})

test('tapping another composer while recording (pointerdown + trailing click) switches voice without dropping the next transcript or arming utterance_end guard, and explicit claimVoiceOnMount claims voice even over an existing panel or <nowhere>', async () => {
  const handlesBefore = new Set(activeHandles())
  const dom = installBrowserGlobals()
  Object.assign(globalThis, { WebSocket: InertSocket })
  const fs = await import('node:fs')
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { ChatComposer } = await import('../src/shapes/ChatComposer')
  const { markPendingVoiceClaim, consumePendingVoiceClaim } = await import('../src/shapes/fleet-utils')
  const voice = await import('../src/voice.mjs')
  const { __test, getActiveVoiceTextarea, enterVoiceSink } = voice

  const root = createRoot(document.getElementById('root')!)
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const ws = new InertSocket()
    __test.setRelaySocket(ws)

    // 1. Mount two composers (alpha and bravo); alpha claims targetless recording initially.
    await act(async () => {
      root.render(createElement('div', null,
        createElement(ChatComposer, {
          key: 'chat:alpha',
          sendTargets: ['fleet:agent-a'],
          agentNames: { 'fleet:agent-a': 'alpha-agent' },
          draftKey: 'chat:alpha',
          isTouchDevice: true,
          onSend: () => true,
        }),
        createElement(ChatComposer, {
          key: 'chat:bravo',
          sendTargets: ['fleet:agent-b'],
          agentNames: { 'fleet:agent-b': 'bravo-agent' },
          draftKey: 'chat:bravo',
          isTouchDevice: true,
          onSend: () => true,
        }),
      ))
    })

    const [taA, taB] = Array.from(document.querySelectorAll('textarea'))
    assert.equal(getActiveVoiceTextarea(), taA)
    assert.equal(__test.state().targetLabel, 'alpha-agent')

    // 2. Simulate real browser tap on bravo's textarea: pointerdown followed immediately by click.
    taB.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }))
    taB.dispatchEvent(new dom.window.Event('click', { bubbles: true }))

    assert.equal(getActiveVoiceTextarea(), taB, 'tapping bravo textarea switches active voice target')
    assert.equal(__test.state().targetLabel, 'bravo-agent')
    assert.equal(
      __test.state().dgIgnoreUntilUtteranceEnd,
      false,
      'retargeting must not arm _dgIgnoreUntilUtteranceEnd without submittedText',
    )

    // 3. Immediately speak into bravo within <450ms of the tap's trailing click:
    //    must NOT be dropped as "DROPPED transcript (user editing)"!
    const epochB = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch: epochB, text: 'hello bravo immediately after tap', is_final: false })
    assert.equal(taB.value, 'hello', 'interim immediately after tap must not be suppressed by trailing click')
    __test.deepgramMessage({ type: 'transcript', epoch: epochB, text: 'hello bravo immediately after tap', is_final: true, speech_final: true })
    assert.equal(taB.value, 'hello bravo immediately after tap', 'final transcript must land in bravo composer')

    // 4. User spawns a new chat panel (markPendingVoiceClaim -> consumePendingVoiceClaim -> claimVoiceOnMount=true)
    //    while voice is in <nowhere> (or while another composer is active): the new panel MUST claim voice!
    enterVoiceSink()
    assert.equal(__test.state().targetLabel, '<nowhere>')
    markPendingVoiceClaim('shape:new-chat')
    const shouldClaim = consumePendingVoiceClaim('shape:new-chat')
    assert.equal(shouldClaim, true)
    assert.equal(consumePendingVoiceClaim('shape:new-chat'), false, 'pending voice claim is consumed once')

    await act(async () => {
      root.render(createElement('div', null,
        createElement(ChatComposer, {
          key: 'chat:alpha',
          sendTargets: ['fleet:agent-a'],
          agentNames: { 'fleet:agent-a': 'alpha-agent' },
          draftKey: 'chat:alpha',
          isTouchDevice: true,
          onSend: () => true,
        }),
        createElement(ChatComposer, {
          key: 'chat:new',
          sendTargets: ['fleet:agent-c'],
          agentNames: { 'fleet:agent-c': 'charlie-agent' },
          draftKey: 'chat:new',
          isTouchDevice: true,
          claimVoiceOnMount: shouldClaim,
          onSend: () => true,
        }),
      ))
    })

    const textareas = Array.from(document.querySelectorAll('textarea'))
    const taC = textareas[1]!
    assert.equal(getActiveVoiceTextarea(), taC, 'user-spawned chat composer with claimVoiceOnMount must claim voice even from <nowhere>')
    assert.equal(__test.state().targetLabel, 'charlie-agent')

    // 5. Verify draw tool (Pencil) no longer disables pointer-events on FleetChatShape or HUD chat panels.
    const chatShapeSource = fs.readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
    const hudCssSource = fs.readFileSync(new URL('../src/overlays/FleetHUD.css', import.meta.url), 'utf8')
    const chatCssSource = fs.readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
    assert.doesNotMatch(chatShapeSource, /fleet-pen-mode/, 'FleetChatShape must not apply fleet-pen-mode pointer-events: none')
    assert.doesNotMatch(hudCssSource, /fleet-pen-mode/, 'FleetHUD.css must not disable pointer-events in draw mode')
    assert.doesNotMatch(chatCssSource, /fleet-pen-mode/, 'fleet-chat.css must not disable pointer-events in draw mode')
    assert.match(chatShapeSource, /CHAT_CONTROL_SELECTOR = '[^']*\.fleet-chat-input-area'/, 'CHAT_CONTROL_SELECTOR must protect .fleet-chat-input-area from canvas tool capture')
  } finally {
    __test.setRecording(false)
    await act(async () => root.unmount())
    dom.window.close()
    closeNewMessagePorts(handlesBefore)
  }
})
