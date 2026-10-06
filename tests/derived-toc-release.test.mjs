import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Client globals before the module graph loads: activeConfig throws without
// the injected config, by design.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://tlda.test/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.localStorage = dom.window.localStorage
dom.window.__TLDA_CONFIG__ = {
  name: 'testing',
  database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
  store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
  licenseKey: '',
  pages: 'store',
}

const { assembleDerivedBookToc } = await import('../src/bookCollection.ts')

const TOCS = {
  'rel-chapter-a': [
    { title: 'A head', level: 'chapter', page: 1 },
    { title: 'A section', level: 'section', page: 1, anchor: 'a-section' },
  ],
}

let fetched = []
globalThis.fetch = async (url) => {
  fetched.push(String(url))
  const name = String(url).match(/\/docs\/([^/]+)\/toc\.json/)?.[1]
  const toc = name ? TOCS[name] : null
  if (!toc) return { status: 404, ok: false, json: async () => ({ error: 'Not found' }) }
  return { status: 200, ok: true, json: async () => toc }
}

// Member names are distinct per test: the strict TOC cache is module-level,
// so a reused name would serve the first test's bytes to the second.
test('unreleased members are dropped before any fetch', async () => {
  fetched = []
  const rows = await assembleDerivedBookToc([
    { name: 'rel-chapter-a', title: 'Released', item: 'chapters/a.qmd', level: 'chapter', linked: true, released: true },
    { name: 'unrel-chapter-b', title: 'Unreleased', item: 'chapters/b.qmd', level: 'chapter', linked: true, released: false },
    { name: 'unrel-hole-c', title: 'Unreleased Hole', item: 'chapters/c.qmd', level: 'chapter', linked: false, released: false },
  ])
  assert.deepEqual(rows.map(row => row.title), ['Released', 'A section'])
  assert.deepEqual(fetched, ['https://tlda.test/docs/rel-chapter-a/toc.json'])
})

test('released-but-unlinked members stay as unbuilt rows', async () => {
  fetched = []
  const rows = await assembleDerivedBookToc([
    { name: 'hole-d', title: 'Taught Hole', item: 'chapters/d.qmd', level: 'chapter', linked: false, released: true },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, 'Taught Hole')
  assert.equal(rows[0].unbuilt, true)
  assert.deepEqual(fetched, [])
})

test('an absent flag reads as released (old servers keep everything)', async () => {
  fetched = []
  const rows = await assembleDerivedBookToc([
    { name: 'legacy-e', title: 'Legacy', item: 'chapters/e.qmd', level: 'chapter', linked: false },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, 'Legacy')
  assert.deepEqual(fetched, [])
})
