import assert from 'node:assert/strict'
import test from 'node:test'
import { lazyModule } from '../src/lazyModule'
import { liveRoomLoadingRuntime } from '../src/livekit/liveSession'
import { voiceControlStrings } from '../src/panels/tocVoiceState'

// livekit-client and xterm load on first use. A failed download must stay
// retryable — a cached rejection would leave a terminal or a voice room broken
// for the rest of the page's life — and must be visible where it happened.

test('a failed load is not kept: the next load imports again', async () => {
  let calls = 0
  const lazy = lazyModule(async () => {
    calls += 1
    if (calls === 1) throw new Error('chunk 404')
    return { value: 'loaded' }
  })
  await assert.rejects(lazy.load(), /chunk 404/)
  assert.equal(lazy.current(), null)
  assert.deepEqual(await lazy.load(), { value: 'loaded' })
  assert.equal(calls, 2)
  await lazy.load()
  assert.equal(calls, 2, 'a loaded module is not imported again')
})

test('a mounted component retries a failed load in place', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = await import('react')
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { useLazyModule } = await import('../src/lazyModule')

  let calls = 0
  const lazy = lazyModule(async () => {
    calls += 1
    if (calls === 1) throw new Error('network down')
    return { value: 'terminal' }
  })
  let latest: ReturnType<typeof useLazyModule<{ value: string }>> | null = null
  function Harness() {
    latest = useLazyModule(lazy)
    return null
  }
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(createElement(Harness)) })
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  assert.equal(latest!.mod, null)
  assert.equal(latest!.error, 'network down')

  await act(async () => { latest!.retry() })
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  assert.deepEqual(latest!.mod, { value: 'terminal' })
  assert.equal(latest!.error, null)
  assert.equal(calls, 2)
  await act(async () => { root.unmount() })
})

test('while the voice module downloads the session reads as connecting, and the label says so', () => {
  const loading = liveRoomLoadingRuntime({ intent: true, status: 'idle' }, null)
  assert.deepEqual(loading, { leave: false, runtime: { status: 'connecting', error: null } })
  const label = voiceControlStrings({ intent: true, muteIntent: false, status: 'connecting', error: null })
  assert.equal(label.label, 'Connecting…')
  assert.equal(label.active, false)
})

test('a failed voice download clears the intent and shows the join failure', () => {
  const failed = liveRoomLoadingRuntime({ intent: true, status: 'connecting' }, 'chunk 404')
  assert.equal(failed.leave, true, 'the intent is cleared so joining again retries the download')
  assert.equal(failed.runtime?.status, 'error')
  assert.match(String(failed.runtime?.error), /voice module failed to load: chunk 404/)
  const label = voiceControlStrings({ intent: false, muteIntent: false, status: 'error', error: String(failed.runtime?.error) })
  assert.equal(label.failed, true)
})

test('joining again after a failure goes back to connecting', () => {
  const rejoin = liveRoomLoadingRuntime({ intent: true, status: 'error' }, null)
  assert.deepEqual(rejoin, { leave: false, runtime: { status: 'connecting', error: null } })
})

test('leaving while the module is still downloading returns to idle', () => {
  assert.deepEqual(liveRoomLoadingRuntime({ intent: false, status: 'connecting' }, null), { leave: false, runtime: { status: 'idle' } })
  assert.deepEqual(liveRoomLoadingRuntime({ intent: false, status: 'idle' }, null), { leave: false, runtime: null })
})

test('mounted voice controller: a failed download, then a rejoin that succeeds late', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { LiveRoomController } = await import('../src/livekit/LiveRoomController')
  const live = await import('../src/livekit/liveSession')

  let calls = 0
  let mounted = 0
  let finishSecond: (() => void) | null = null
  const LiveRoomAudio = () => { mounted += 1; return null }
  const module = lazyModule(() => {
    calls += 1
    if (calls === 1) return Promise.reject(new Error('chunk 404'))
    return new Promise<{ LiveRoomAudio: typeof LiveRoomAudio }>(resolve => { finishSecond = () => resolve({ LiveRoomAudio }) })
  })
  const tick = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })

  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(createElement(LiveRoomController, { module, projectName: 'p', editor: {} as never })) })

  await act(async () => { live.joinLiveSession() })
  await tick(); await tick()
  assert.equal(live.getLiveSession().status, 'error', 'the failed download is the join failure')
  assert.equal(live.getLiveSession().intent, false, 'and the intent is cleared')

  await act(async () => { live.joinLiveSession() })
  await tick(); await tick()
  assert.equal(live.getLiveSession().intent, true, 'the rejoin is not cancelled by the previous failure')
  assert.equal(live.getLiveSession().status, 'connecting')
  assert.equal(calls, 2, 'the rejoin imports again')
  assert.equal(mounted, 0)

  await act(async () => { finishSecond!() })
  await tick()
  assert.ok(mounted > 0, 'the late success mounts the room controller')
  await act(async () => { root.unmount() })
})
