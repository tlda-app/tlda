import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { injectPublicationBridge, injectSlidesBridge } from './html-injector.mjs'

// One deck source, two surfaces: the published copy turns swipe on when it is
// opened on its own; inside tlda (the publication embedded with `_tldaShape`,
// or the app's own deck page) touch stays off.
const deck = '<!doctype html><html><head><title>d</title></head><body><div class="reveal"><div class="slides"><section id="a">A</section><section id="b">B</section></div></div></body></html>'
const TOUCH_SCRIPT = /<script id="tlda-standalone-deck-touch">([\s\S]*?)<\/script>/

function run(search, { ready = true } = {}) {
  const configured = []
  const handlers = {}
  const listeners = {}
  const Reveal = {
    configure: options => configured.push(options),
    isReady: () => ready,
    on: (event, fn) => { (handlers[event] ||= []).push(fn) },
  }
  const window = {
    location: { search },
    addEventListener: (event, fn) => { (listeners[event] ||= []).push(fn) },
  }
  const script = TOUCH_SCRIPT.exec(injectPublicationBridge(deck))[1]
  runInNewContext(script, { window, Reveal, URLSearchParams })
  return { get configured() { return JSON.parse(JSON.stringify(configured)) }, fire: event => (handlers[event] || []).forEach(fn => fn()) }
}

test('the published copy carries the touch script; the app deck page does not', () => {
  assert.match(injectPublicationBridge(deck), TOUCH_SCRIPT)
  assert.doesNotMatch(injectSlidesBridge(deck), TOUCH_SCRIPT)
  // A page that is not a deck gets nothing.
  assert.doesNotMatch(injectPublicationBridge('<html><head></head><body><p>x</p></body></html>'), TOUCH_SCRIPT)
})

test('opened on its own, a published deck turns touch on once Reveal is ready', () => {
  assert.deepEqual(run('').configured, [{ touch: true }])
  const later = run('', { ready: false })
  assert.deepEqual(later.configured, [], 'nothing before Reveal is ready')
  later.fire('ready')
  assert.deepEqual(later.configured, [{ touch: true }])
})

test('embedded in tlda (with _tldaShape), the published deck leaves touch alone', () => {
  assert.deepEqual(run('?_tldaShape=shape%3Adeck&_tldaDeck=1').configured, [])
  assert.deepEqual(run('?_tldaShape=shape%3Adeck', { ready: false }).configured, [])
})
