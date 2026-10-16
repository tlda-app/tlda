import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { snapshotResources } from '../shared/html-snapshot-resources.mjs'

test('carried stylesheet imports retain order, media and imported font bytes', async () => {
  const window = new JSDOM('').window
  const requests = []
  const files = new Map([
    ['https://styles.example/bootstrap.css', '@import"fonts/roboto.css";p{color:red}@import url("print.css") print;'],
    ['https://styles.example/fonts/roboto.css', '@font-face{font-family:Roboto;src:url(./roboto.woff2)}'],
    ['https://styles.example/fonts/roboto.woff2', 'retained-font-bytes'],
    ['https://styles.example/print.css', 'p{color:black}'],
  ])
  const linked = []
  try {
    const tools = snapshotResources(window, async url => {
      requests.push(url)
      assert.ok(files.has(url), `Unexpected resource ${url}`)
      return Object.assign(new window.Blob([files.get(url)]), { text: async () => files.get(url) })
    })
    const styles = await tools.carriedStyles({ stylesheets: ['https://styles.example/bootstrap.css'], inline: [] }, 'https://reader.example/', linked)
    assert.deepEqual(linked, [])
    assert.deepEqual(styles.stylesheets, [])
    assert.match(styles.inline[0], /src:url\("data:.*cmV0YWluZWQtZm9udC1ieXRlcw=="\)/)
    assert.match(styles.inline[0], /}p\{color:red\}@media print\{p\{color:black\}\}/)
    assert.doesNotMatch(styles.inline[0], /@import|https:/)
    assert.equal(requests.length, 4)
  } finally { window.close() }
})

test('failed or cyclic imports stay explicit and cannot appear fully carried', async () => {
  const window = new JSDOM('').window
  try {
    for (const missing of [true, false]) {
      const linked = []
      const tools = snapshotResources(window, async () => {
        if (missing) throw new Error('HTTP 404')
        return Object.assign(new window.Blob(['@import "loop.css";']), { text: async () => '@import "loop.css";' })
      })
      const styles = await tools.carriedStyles({ stylesheets: [], inline: ['@import "loop.css";'] }, 'https://styles.example/loop.css', linked)
      assert.ok(linked.length)
      assert.match(styles.inline[0], /@import/)
      assert.match(linked.join(' '), missing ? /HTTP 404/ : /cyclic/)
    }
  } finally { window.close() }
})
