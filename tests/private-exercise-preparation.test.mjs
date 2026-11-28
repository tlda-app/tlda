import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { installPrivateExercisePreparation, installPrivatePageCapture, serializePrivatePage, sameCaptureIdentity } from '../shared/private-page-capture.mjs'
import { privatePageCaptureScript } from '../server/lib/private-page-capture.mjs'
import { snapshotResources } from '../shared/html-snapshot-resources.mjs'

const identity = { documentKey: 'submission', file: 'work.html', resolvedFile: 'work.html', pageSha256: 'a'.repeat(64), build: null }
const requestId = '01234567-89ab-4cde-8fab-0123456789ab'
const tick = () => new Promise(resolve => setImmediate(resolve))

// These checks exercise admission, correlation and read-only clone mechanics.
// Native layout and the complete marking journey require the actual frontend.
test('selection is parent/origin/pin bound and leaves one-shot whole-page capture independent', async () => {
  const host = new JSDOM('<div id="ans-exr-one" class="callout">Exact answer</div>', {
    url: 'https://backend.example/docs/submission/work.html', runScripts: 'outside-only',
  }).window
  const replies = [], parent = { postMessage: (value, origin) => replies.push({ value, origin }) }
  Object.defineProperty(host, 'parent', { value: parent })
  const target = host.document.getElementById('ans-exr-one')
  target.getBoundingClientRect = () => ({ left: 31, top: 71, width: 480, height: 120 })
  const policy = { parentOrigins: ['https://reader.example'], identity }
  let selectedCalls = 0, fullCalls = 0
  host.eval(`(${installPrivateExercisePreparation.toString()})`)(policy, async (doc, signal, resources, selected, carryPdfPages) => {
    selectedCalls++; assert.equal(doc, host.document); assert.equal(selected, target)
    return { html: '<p>inert diagnostic</p>', cssW: 480, cssH: 120, linked: [], ...(carryPdfPages ? { pdfs: [{ id: 'carried-input', data: 'carried-bytes' }] } : {}) }
  }, null, sameCaptureIdentity)
  host.eval(`(${installPrivatePageCapture.toString()})`)(policy, async () => { fullCalls++; return { html: 'whole page' } }, null, sameCaptureIdentity)
  const send = (patch = {}, origin = 'https://reader.example', source = parent) => host.dispatchEvent(new host.MessageEvent('message', {
    source, origin, data: { type: 'tlda-private-exercise-prepare', version: 1, requestId, identity, exerciseId: 'ans-exr-one', ...patch },
  }))
  try {
    send({}, 'https://attacker.example'); send({}, 'https://reader.example', {})
    send({ requestId: 'bad' }); await tick()
    assert.equal(replies.length, 0); assert.equal(selectedCalls, 0)
    for (const patch of [{ identity: { ...identity, pageSha256: 'b'.repeat(64) } }, { exerciseId: 'ans-missing' }, { exerciseId: '#arbitrary-selector' }]) {
      send(patch); await tick()
      assert.equal(replies.at(-1).value.ok, false); assert.equal(replies.at(-1).value.snapshot, undefined)
    }
    assert.equal(selectedCalls, 0)
    send(); await tick()
    assert.equal(selectedCalls, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(replies.at(-1).value.rect)), { x: 31, y: 71, w: 480, h: 120 })
    assert.equal(replies.at(-1).origin, 'https://reader.example')
    assert.equal(replies.at(-1).value.pdfs, undefined)
    send({ carryPdfPages: true }); await tick()
    assert.equal(selectedCalls, 2)
    assert.equal(replies.at(-1).value.pdfs[0].data, 'carried-bytes')
    assert.equal(replies.at(-1).value.snapshot.pdfs, undefined, 'PDF inputs are not stored as unfinished snapshot properties')
    const header = host.document.createElement('div'); header.className = 'callout-header collapsed'; target.prepend(header)
    send(); await tick(); assert.equal(replies.at(-1).value.ok, false); assert.equal(selectedCalls, 2)
    assert.match(replies.at(-1).value.error, /Open the selected callout/)
    header.remove()
    target.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 })
    send(); await tick(); assert.equal(replies.at(-1).value.ok, false); assert.equal(selectedCalls, 2)
    send({ type: 'tlda-private-page-capture' }); await tick()
    send({ type: 'tlda-private-page-capture' }); await tick()
    assert.equal(fullCalls, 1, 'selected requests do not consume or repeat full-page capture')
    const script = privatePageCaptureScript({ ...policy, exerciseOnly: true })
    assert.doesNotMatch(script, /function installPrivatePageCapture/)
    assert.match(script, /function installPrivateExercisePreparation/)
  } finally { host.close() }
})

test('selected snapshot carries only the exact callout and never changes the active reader', async () => {
  const host = new JSDOM('<style>.callout{color:red}</style><p>Other student material</p><img src="other.png"><div class="callout" id="ans-exr-one"><div class="callout-header collapsed">Answer</div><div class="callout-collapse"><img loading="lazy" src="answer.png"><p>Exact answer</p></div></div>', {
    url: 'https://backend.example/docs/submission/work.html',
  }).window
  await tick()
  const target = host.document.getElementById('ans-exr-one')
  target.getBoundingClientRect = () => ({ width: 480, height: 200 })
  for (const image of target.querySelectorAll('img')) {
    Object.defineProperty(image, 'complete', { value: true }); Object.defineProperty(image, 'naturalWidth', { value: 30 })
  }
  const before = host.document.documentElement.outerHTML
  const sources = []
  host.CSSStyleSheet.prototype.replaceSync = function (text) { this.insertRule(text) }
  const resources = () => ({
    absoluteCssUrls: css => css,
    inlineImage: async image => { sources.push(image.src); image.src = 'data:image/png;base64,AA==' },
    measuredHeight: async () => 200,
  })
  try {
    const copy = await serializePrivatePage(host.document, new AbortController().signal, resources, target)
    assert.equal(copy.cssW, 480); assert.equal(copy.cssH, 200)
    assert.deepEqual(sources, ['https://backend.example/docs/submission/answer.png'])
    assert.match(copy.html, /Exact answer/); assert.doesNotMatch(copy.html, /callout-collapse show/)
    assert.doesNotMatch(copy.html, /Other student material|other.png|loading="lazy"/)
    assert.equal(host.document.documentElement.outerHTML, before)
  } finally { host.close() }
})

test('selected capture uses real resource helpers without even transient reader DOM mutation', async () => {
  const host = new JSDOM('<div class="callout" id="ans-exr-one"><p>Retained answer</p></div>', {
    url: 'https://backend.example/docs/submission/work.html',
  }).window
  await tick()
  const target = host.document.getElementById('ans-exr-one')
  target.getBoundingClientRect = () => ({ width: 480, height: 200 })
  const changes = []
  const observe = new host.MutationObserver(records => changes.push(...records))
  observe.observe(host.document.body, { childList: true, subtree: true, attributes: true })
  try {
    const before = host.document.documentElement.outerHTML
    const result = await serializePrivatePage(host.document, new AbortController().signal, snapshotResources, target)
    await tick()
    assert.equal(result.cssH, 200); assert.equal(changes.length, 0)
    assert.equal(host.document.documentElement.outerHTML, before)
    // Positive control: the actual legacy measuring helper inserts/removes a
    // frame. Observing final HTML alone would miss precisely this mutation.
    const abort = new AbortController()
    const measured = snapshotResources(host).measuredHeight(host.document, result.html, 480, abort.signal).catch(error => {
      assert.match(error.message, /cancelled/)
    })
    await tick(); abort.abort()
    await measured; await tick()
    assert.ok(changes.some(record => [...record.addedNodes].some(node => node.nodeName === 'IFRAME')))
    assert.equal(host.document.documentElement.outerHTML, before)
  } finally { observe.disconnect(); host.close() }
})

test('PDF marking carries admitted bytes without mutating the reader or accepting active embeds', async () => {
  const host = new JSDOM('<div class="callout" id="ans-exr-one"><p>Before PDF</p><embed src="answer.pdf"><p>After PDF</p></div>', {
    url: 'https://backend.example/docs/submission/received/01234567-89ab-4cde-8fab-0123456789ab/work.html',
  }).window
  await tick()
  const target = host.document.getElementById('ans-exr-one')
  target.getBoundingClientRect = () => ({ width: 480, height: 200 })
  const calls = [], changes = []
  const observe = new host.MutationObserver(records => changes.push(...records))
  observe.observe(host.document.body, { childList: true, subtree: true, attributes: true })
  let mime = 'application/pdf'
  host.CSSStyleSheet.prototype.replaceSync = function (text) { this.insertRule(text) }
  host.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, blob: async () => new host.Blob(['%PDF-retained-original'], { type: mime }) } }
  const capture = capable => serializePrivatePage(host.document, new AbortController().signal, snapshotResources, target, capable)
  try {
    const before = host.document.documentElement.outerHTML
    await assert.rejects(capture(false), /unsupported embedded content/, 'old callers still refuse PDF embeds')
    const copied = await capture(true)
    assert.equal(copied.pdfs.length, 1)
    assert.equal(host.atob(copied.pdfs[0].data.split(',')[1]), '%PDF-retained-original')
    assert.match(copied.html, /Before PDF/); assert.match(copied.html, /After PDF/)
    assert.doesNotMatch(copied.html, /<embed|answer\.pdf|%PDF/)
    assert.equal(new host.DOMParser().parseFromString(copied.html, 'text/html').getElementById(copied.pdfs[0].id).tagName, 'SPAN')
    assert.equal(calls[0].url, 'https://backend.example/docs/submission/received/01234567-89ab-4cde-8fab-0123456789ab/answer.pdf')
    assert.equal(calls[0].init.credentials, 'same-origin'); assert.equal(calls[0].init.redirect, 'error')
    await tick(); assert.equal(changes.length, 0); assert.equal(host.document.documentElement.outerHTML, before)
    const embed = target.querySelector('embed')
    embed.src = 'figures/nested/answer.pdf'
    const nested = await capture(true)
    assert.equal(nested.pdfs.length, 1)
    assert.equal(calls.at(-1).url, 'https://backend.example/docs/submission/received/01234567-89ab-4cde-8fab-0123456789ab/figures/nested/answer.pdf')
    for (const ref of ['../aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/answer.pdf', '/docs/submission/received/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/answer.pdf', 'figures/%2e%2e/%2e%2e/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/answer.pdf', 'https://attacker.example/answer.pdf', '/docs/another/answer.pdf', '../../../another/answer.pdf', 'answer.pdf?classroomToken=secret', 'active.html']) {
      embed.src = ref
      const count = calls.length
      await assert.rejects(capture(true), /outside this admitted document/)
      assert.equal(calls.length, count, 'outside inputs are refused before fetching')
    }
    embed.src = 'answer.pdf'; mime = 'text/html'
    await assert.rejects(capture(true), /did not return PDF bytes/)
    mime = 'application/pdf'
    host.history.replaceState(null, '', '/docs/submission/chapters/work.html')
    embed.src = '../figures/answer.pdf'
    const ordinary = await capture(true)
    assert.equal(ordinary.pdfs.length, 1)
    assert.equal(calls.at(-1).url, 'https://backend.example/docs/submission/figures/answer.pdf', 'ordinary documents keep their output root')
    embed.replaceWith(host.document.createElement('iframe'))
    await assert.rejects(capture(true), /unsupported embedded content/)
  } finally { observe.disconnect(); host.close() }
})

// What a capture refusal reports about the hosts it waited on, as written by
// serializePrivatePage, plus a raw resource address a carry error may hold.
const HOST_FAILURE = 'Submitted page capture was cancelled while waiting for 2 mathematics element(s) to render (math script from https://cdn.jsdelivr.net). '
  + 'A submitted page stylesheet (from https://backend.example) could not be carried: it loads from https://fonts.googleapis.com (no response). '
  + 'https://fonts.googleapis.com/css2?family=Proof&key=query-control: no response.'

test('a refusal keeps the origins it names and drops resource paths and queries', async () => {
  const host = new JSDOM('<div id="ans-exr-one" class="callout">Exact answer</div>', {
    url: 'https://backend.example/docs/submission/work.html', runScripts: 'outside-only',
  }).window
  const replies = [], parent = { postMessage: value => replies.push(value) }
  Object.defineProperty(host, 'parent', { value: parent })
  host.document.getElementById('ans-exr-one').getBoundingClientRect = () => ({ left: 0, top: 0, width: 480, height: 120 })
  const policy = { parentOrigins: ['https://reader.example'], identity }
  const refuse = async () => { throw new Error(HOST_FAILURE) }
  host.eval(`(${installPrivateExercisePreparation.toString()})`)(policy, refuse, null, sameCaptureIdentity)
  host.eval(`(${installPrivatePageCapture.toString()})`)(policy, refuse, null, sameCaptureIdentity)
  const send = type => host.dispatchEvent(new host.MessageEvent('message', {
    source: parent, origin: 'https://reader.example', data: { type, version: 1, requestId, identity, exerciseId: 'ans-exr-one' },
  }))
  try {
    send('tlda-private-exercise-prepare'); await tick()
    const prepared = replies.at(-1).error
    assert.equal(prepared, 'Submitted page capture was cancelled while waiting for 2 mathematics element(s) to render (math script from https://cdn.jsdelivr.net). '
      + 'A submitted page stylesheet (from https://backend.example) could not be carried: it loads from https://fonts.googleapis.com (no response). '
      + 'https://fonts.googleapis.com: no response.')
    send('tlda-private-page-capture'); await tick()
    const exported = replies.at(-1).error
    // The export path keeps a resource's path, as before; never its query.
    assert.equal(exported, 'Submitted page capture was cancelled while waiting for 2 mathematics element(s) to render (math script from https://cdn.jsdelivr.net). '
      + 'A submitted page stylesheet (from https://backend.example) could not be carried: it loads from https://fonts.googleapis.com (no response). '
      + 'https://fonts.googleapis.com/css2: no response.')
    for (const error of [prepared, exported]) assert.doesNotMatch(error, /query-control|family=|\?|\[resource\]/)
  } finally { host.close() }
})
