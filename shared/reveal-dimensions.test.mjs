import test from 'node:test'
import assert from 'node:assert/strict'
import { readDeckDimensions } from './reveal-dimensions.mjs'

test('slide dimensions come from Reveal configuration, not earlier percentage CSS', () => {
  const html = '<style>.slide { height: 100%; }</style><img style="width:100.0%">' +
    '<script>Reveal.initialize({ menu: { side: "left" }, width: 1290, height: 1000 })</script>'
  assert.deepEqual(readDeckDimensions(html), { width: 1290, height: 1000 })
  assert.deepEqual(readDeckDimensions('<style>.slide { width: 100%; height: 100%; }</style>'), { width: 960, height: 700 })
})
