import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function initialiseLayout({ deckMode = true } = {}) {
  const source = readFileSync(new URL('./html-injector.mjs', import.meta.url), 'utf8')
  const bridge = source.indexOf('const SLIDES_BRIDGE_SCRIPT = `')
  const start = source.indexOf('  function init() {', bridge)
  const end = source.indexOf('    bindXrefHovers();', start)
  assert.ok(bridge >= 0 && start > bridge && end > start)
  const figure = { width: 800, height: 500 }
  const calls = []
  const Reveal = {
    isReady: () => true,
    layout(...args) {
      calls.push({ receiver: this, args })
      figure.width = 0
      figure.height = 0
      return 'layout result'
    },
  }
  const originalLayout = Reveal.layout
  vm.runInNewContext(source.slice(start, end) + '\n}\ninit();', {
    Reveal,
    deckMode,
    document: { querySelectorAll: () => [] },
    restoreStretchFigures() { figure.width = 800; figure.height = 500 },
    setTimeout() { throw new Error('The ready Reveal instance should not retry init') },
  })
  return { Reveal, originalLayout, figure, calls }
}

test('a late public Reveal layout returns only after stretch figures are restored', () => {
  const { Reveal, figure, calls } = initialiseLayout()
  assert.equal(Reveal.layout('typeset'), 'layout result')
  assert.deepEqual(figure, { width: 800, height: 500 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].receiver, Reveal)
  assert.deepEqual(calls[0].args, ['typeset'])
})

test('standalone Reveal keeps its original layout function', () => {
  const { Reveal, originalLayout } = initialiseLayout({ deckMode: false })
  assert.equal(Reveal.layout, originalLayout)
})
