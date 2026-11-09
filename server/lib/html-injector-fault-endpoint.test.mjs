import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

// Where a page's fault report goes: the back end its reader is configured
// with, the serving host for a served page, and nowhere but the console when a
// file reader has no back end. Never the static host of a published page.
const INJECTOR = join(dirname(fileURLToPath(import.meta.url)), 'html-injector.mjs')

function beaconSource() {
  const src = readFileSync(INJECTOR, 'utf8')
  const open = src.indexOf('`', /const FAULT_BEACON_SCRIPT = `/.exec(src).index)
  const text = new vm.Script('`' + src.slice(open + 1, src.indexOf('\n`\n', open)) + '`').runInNewContext({})
  return text.replace(/^\s*<script>/, '').replace(/<\/script>\s*$/, '')
}

function reportFault(parent) {
  const handlers = {}, beacons = [], fetches = [], consoled = []
  const window = {
    addEventListener: (type, handler) => { handlers[type] = handler },
    location: { href: 'https://site.example/static/decks/a.html?_tldaShape=s', search: '?_tldaShape=s' },
  }
  window.window = window
  window.parent = parent === undefined ? window : parent
  const sandbox = {
    window, document: { readyState: 'loading', body: { innerText: '' }, querySelectorAll: () => [], querySelector: () => null, addEventListener: () => {} },
    navigator: { sendBeacon: (url, blob) => { beacons.push({ url, type: blob.type }); return true } },
    location: window.location, URLSearchParams, setTimeout: () => {},
    Blob: class { constructor(parts, options) { this.type = options.type } },
    fetch: (url, init) => { fetches.push({ url, init }); return { catch: () => {} } },
    console: { error: (...args) => consoled.push(args) }, JSON, Object, String, Date,
  }
  vm.createContext(sandbox)
  new vm.Script(beaconSource()).runInContext(sandbox)
  handlers.error({ message: 'boom', filename: 'a.js', lineno: 1, colno: 2, error: { stack: 'stack' }, target: window })
  return { beacons, fetches, consoled }
}

test('a published page framed by its file reader reports to the configured back end as text', () => {
  const parent = { postMessage: () => {}, __TLDA_CONFIG__: { pages: 'files', database: { http: 'https://backend.example' } } }
  const { beacons, consoled } = reportFault(parent)
  assert.deepEqual(beacons, [{ url: 'https://backend.example/api/log', type: 'text/plain' }])
  assert.equal(consoled.length, 0)
})

test('a file reader with no back end keeps the report on the console, off the page host', () => {
  const parent = { postMessage: () => {}, __TLDA_CONFIG__: { pages: 'files' } }
  const { beacons, fetches, consoled } = reportFault(parent)
  assert.equal(beacons.length + fetches.length, 0)
  assert.equal(consoled.length, 1)
})

test('a page served by its server reports to that server as before', () => {
  const parent = { postMessage: () => {}, __TLDA_CONFIG__: { pages: 'store', database: { http: 'https://other.example' } } }
  assert.deepEqual(reportFault(parent).beacons, [{ url: '/api/log', type: 'application/json' }])
  assert.deepEqual(reportFault(undefined).beacons, [{ url: '/api/log', type: 'application/json' }])
})
