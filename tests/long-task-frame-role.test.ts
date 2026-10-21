import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { htmlPerfFrameRole, longTaskFrameRole, tagPerfFrame } from '../src/longTaskFrameRole'
import { createHtmlFrameController } from '../src/htmlFrameUpdate'
import { loadRuntimeProbePage } from '../src/runtimeErrorProbeCore'
import { sanitizePerfUrl, stringifyPerfTelemetry } from '../src/perfTelemetry'

test('only a single browser-attributed known iframe ID produces a finite role', () => {
  const roles = ['deck-preview', 'writing-view', 'runtime-probe', 'other-frame'] as const
  for (const role of roles) {
    const frame = { id: '' }
    tagPerfFrame(frame, role)
    const entry = { name: 'same-origin-descendant', attribution: [{ containerType: 'iframe', containerId: frame.id, containerSrc: 'https://user:pass@example.test/?token=SECRET', containerName: 'PRIVATE' }] }
    assert.equal(longTaskFrameRole(entry), role)
    const recordedId = frame.id
    tagPerfFrame(frame, role)
    assert.notEqual(frame.id, recordedId)
    assert.equal(longTaskFrameRole(entry), role, 'classification does not need the original frame still in the DOM')
  }
  for (const entry of [
    { name: 'same-origin-descendant' },
    { name: 'same-origin-descendant', attribution: [] },
    { name: 'same-origin-descendant', attribution: [null] },
    { name: 'same-origin-descendant', attribution: [{ containerType: 'iframe', containerId: 'user-document' }] },
    { name: 'same-origin-descendant', attribution: [{ containerType: 'iframe', containerId: 'tlda-perf-frame-runtime-probe-1?token=SECRET' }] },
    { name: 'same-origin-descendant', attribution: [{ containerType: 'iframe', containerId: 'tlda-perf-frame-runtime-probe-0' }] },
    { name: 'same-origin-descendant', attribution: [{ containerType: 'object', containerId: 'tlda-perf-frame-runtime-probe-1' }] },
    { name: 'multiple-contexts', attribution: [{ containerType: 'iframe', containerId: 'tlda-perf-frame-runtime-probe-1' }] },
    { name: 'cross-origin-descendant', attribution: [{ containerType: 'iframe', containerId: 'tlda-perf-frame-runtime-probe-1' }] },
    { name: 'same-origin-descendant', attribution: [{}, {}] },
  ]) assert.equal(longTaskFrameRole(entry), 'unknown')
})

test('the actual visible and probe constructors tag frames before insertion/navigation', async () => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const controller = createHtmlFrameController(host, { onCommit() {}, onError() {}, isFailed: () => false })
  const roleOf = (frame: HTMLIFrameElement) => longTaskFrameRole({ name: 'same-origin-descendant', attribution: [{ containerType: 'iframe', containerId: frame.id }] })
  try {
    const first = controller.setUrl('/deck.html?_tldaDeck=1&token=SECRET')
    const deck = host.lastElementChild as HTMLIFrameElement
    assert.equal(roleOf(deck), 'deck-preview')
    deck.dispatchEvent(new dom.window.Event('load')); await first
    const next = controller.setUrl('/deck.html?_tldaDeck=1&_tldaWriting=1')
    const writing = host.lastElementChild as HTMLIFrameElement
    assert.equal(writing.style.visibility, 'hidden')
    assert.equal(roleOf(writing), 'writing-view', 'a staged replacement retains its purpose, not a claim about visibility')
    writing.dispatchEvent(new dom.window.Event('load')); await next
    const probe = loadRuntimeProbePage('/deck.html', dom.window.document, 0, 100)
    const hidden = dom.window.document.body.lastElementChild as HTMLIFrameElement
    assert.equal(roleOf(hidden), 'runtime-probe')
    assert.equal(hidden.getAttribute('aria-hidden'), 'true')
    probe.dispose(); assert.equal(await probe.loaded, false)
    assert.equal(htmlPerfFrameRole('/other.html', dom.window.document.baseURI), 'other-frame')
    assert.equal(htmlPerfFrameRole('http://[invalid', dom.window.document.baseURI), 'other-frame')
  } finally { controller.dispose(); dom.window.close() }
})

test('performance serialization strips URL query/hash/user-info including nested and toJSON fields', () => {
  const raw = 'https://USER_CANARY:PASS_CANARY@example.test/assets/index.js?token=QUERY_CANARY#HASH_CANARY'
  const payload = {
    href: raw,
    trace: { resources: [raw, '/deck.html?token=REL_CANARY#HASH_CANARY', 'data:text/html,CONTENT_CANARY'], frames: [{ name: 'applyDeckLayout', resourceId: 0 }] },
    navigation: { toJSON: () => ({ name: raw, startTime: 10 }) },
    error: `fetch failed at ${raw} while reading`,
    frameRole: 'runtime-probe', duration: 21083,
    viewer: { id: 'fleet:example', name: 'example' },
  }
  const json = stringifyPerfTelemetry(payload)
  assert.doesNotMatch(json, /USER_CANARY|PASS_CANARY|QUERY_CANARY|HASH_CANARY|REL_CANARY|CONTENT_CANARY/)
  const out = JSON.parse(json)
  assert.equal(out.href, 'https://example.test/assets/index.js')
  assert.deepEqual(out.trace.resources, ['https://example.test/assets/index.js', '/deck.html', '[redacted-url]'])
  assert.equal(out.trace.frames[0].name, 'applyDeckLayout')
  assert.equal(out.navigation.name, 'https://example.test/assets/index.js')
  assert.equal(out.duration, 21083)
  assert.equal(out.viewer.id, 'fleet:example')
  assert.equal(sanitizePerfUrl('//USER_CANARY:PASS_CANARY@example.test/a?q=QUERY_CANARY#HASH_CANARY'), 'https://example.test/a')
  assert.equal(sanitizePerfUrl('http://[invalid?QUERY_CANARY'), '[redacted-url]')
})
