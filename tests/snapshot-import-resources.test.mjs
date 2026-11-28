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

// tldraw's own cursor rule, as the drawable-tldraw extension ships it in its
// stylesheet: a quoted SVG data URI whose markup holds single quotes and an
// inner url(%23shadow) filter reference. The whole quoted url() is one token,
// so the inner reference is neither fetched nor reported, and a sibling
// relative url() is still carried.
const TLDRAW_CURSOR = `url("data:image/svg+xml,<svg height='32' width='32' viewBox='0 0 32 32' xmlns='http://www.w3.org/2000/svg' style='color: black;'><defs><filter id='shadow' y='-40%' x='-40%' width='180px' height='180%' color-interpolation-filters='sRGB'><feDropShadow dx='1' dy='1' stdDeviation='1.2' flood-opacity='.5'/></filter></defs><g fill='none' transform='rotate(0 16 16)' filter='url(%23shadow)'><path d='m12 24.4219v-16.015l11.591 11.619h-6.781l-.411.124z' fill='white'/><path d='m21.0845 25.0962-3.605 1.535-4.682-11.089 3.686-1.553z' fill='white'/><path d='m19.751 24.4155-1.844.774-3.1-7.374 1.841-.775z' fill='black'/><path d='m13 10.814v11.188l2.969-2.866.428-.139h4.768z' fill='black'/></g></svg>")`

test('a quoted data-URI cursor is carried whole, and its inner fragment reference is not fetched', async () => {
  const window = new JSDOM('').window
  const requests = []
  const css = `.tl-container{cursor:${TLDRAW_CURSOR} 12 8,default}.mark{background:url(img/mark.png)}.f{filter:url(#local)}`
  try {
    const tools = snapshotResources(window, async url => {
      requests.push(url)
      if (url !== 'https://styles.example/ext/img/mark.png') throw new Error('HTTP 404')
      return Object.assign(new window.Blob(['png-bytes']), { text: async () => 'png-bytes' })
    })
    const linked = []
    const styles = await tools.carriedStyles({ stylesheets: [], inline: [css] }, 'https://styles.example/ext/drawable.css', linked)
    assert.deepEqual(linked, [], 'nothing is left linked')
    assert.deepEqual(requests, ['https://styles.example/ext/img/mark.png'], 'only the real relative resource is fetched')
    assert.ok(styles.inline[0].includes(`cursor:${TLDRAW_CURSOR} 12 8,default`), 'the data URI is carried byte for byte')
    assert.match(styles.inline[0], /\.mark\{background:url\("data:[^"]*"\)\}/)
    assert.ok(styles.inline[0].includes('filter:url(#local)'))
    assert.equal(tools.absoluteCssUrls(css, 'https://styles.example/ext/drawable.css').includes(`cursor:${TLDRAW_CURSOR}`), true, 'absolutizing leaves the data URI alone')
  } finally { window.close() }
})

test('url() tokens: a comment opens no string, %23 names a path, and an empty url() names nothing', async () => {
  const window = new JSDOM('').window
  const requests = []
  try {
    const tools = snapshotResources(window, async url => {
      requests.push(url)
      return Object.assign(new window.Blob(['bytes']), { text: async () => 'bytes' })
    })
    const css = "/* don't */ .a{background:url(img/a.png)} .b{background:url(%23hash.png)} .c{background:url(\"\")} .d{filter:url(#local)}"
    assert.deepEqual(tools.cssUrlTokens(css).map(token => token.ref), ['img/a.png', '%23hash.png', '', '#local'])
    assert.deepEqual(tools.cssUrlTokens(css).filter(token => !tools.localCssRef(token.ref)).map(token => token.ref), ['img/a.png', '%23hash.png'])
    const linked = []
    await tools.carriedStyles({ stylesheets: [], inline: [css] }, 'https://styles.example/ext/sheet.css', linked)
    assert.deepEqual(linked, [])
    // Not the stylesheet's own address for the empty url().
    assert.deepEqual(requests, ['https://styles.example/ext/img/a.png', 'https://styles.example/ext/%23hash.png'])
  } finally { window.close() }
})
