import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

test('paper links resolve compiled destinations in their target after a rebuild', async () => {
  const dom = new JSDOM('', { url: 'https://app.example.test' })
  Object.assign(globalThis, { window: dom.window, location: dom.window.location, localStorage: dom.window.localStorage })
  ;(dom.window as any).__TLDA_CONFIG__ = { database: { http: 'https://app.example.test' }, store: { http: 'https://app.example.test' } }
  const sourceMap = await import('../src/sourceMap.ts')
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url: string) => {
    calls.push(url)
    return new Response(JSON.stringify({ labels: url.includes('main-source') ? [
      { label: 'prop:main', type: 'prop', number: '3.1', page: 21, title: '', anchor: 'theorem.3.1' },
    ] : [
      { label: 'prop:appendix', type: 'prop', number: 'S7.3', page: 105, title: '', anchor: 'lemma.S7.3' },
      { label: 'lem:appendix', type: 'lem', number: 'S7.3', page: 108, title: '', anchor: 'lemma.S7.6' },
      { label: 'eq:appendix', type: 'eq', number: 'S7.3', page: 100, title: '', anchor: 'equation.7.3' },
    ], pages: { 21: [{ y: 352.9, file: 'sections/estimator.tex', line: 136 }] } }))
  }) as typeof fetch
  try {
    const targets = [{ name: 'main', pages: 54 }, { name: 'supplement', pages: 110 }]
    for (let build = 0; build < 2; build++) {
      sourceMap.clear()
      await sourceMap.load('paper', targets)
      assert.equal(sourceMap.resolveReference('loc461', 'lemma.S7.3', 'supplement')?.label, 'prop:appendix')
      assert.equal(sourceMap.resolveReference('loc461', 'lemma.S7.3', 'supplement')?.page, 159)
      assert.equal(sourceMap.resolveReference('loc462', 'equation.7.3', 'supplement')?.page, 154)
      assert.equal(sourceMap.resolveReference('theorem.3.1', 'main.pdf#theorem.3.1', 'main')?.page, 21)
      assert.equal(sourceMap.resolveReference('theorem.3.1', 'theorem.3.1', 'supplement'), null)
      assert.equal(sourceMap.resolveReference('S7.3', 'S7.3', 'supplement'), null)
      assert.deepEqual(sourceMap.resolveSourcePlace('/docs/paper/sections/estimator.html#L136'), {
        page: 21, y: 352.9, file: 'sections/estimator.tex', line: 136,
      })
      assert.equal(sourceMap.resolveSourcePlace('/docs/other/sections/estimator.html#L136'), null)
      assert.equal(sourceMap.resolveSourcePlace('https://other.example/docs/paper/sections/estimator.html#L136'), null)
      assert.equal(sourceMap.resolveSourcePlace('/docs/paper/sections/absent.html#L136'), null)
    }
    assert.equal(calls.length, 4)
  } finally {
    globalThis.fetch = originalFetch
    sourceMap.clear()
    dom.window.close()
  }
})
