import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

test('SVG page link rewriting separates intra-document #anchors from external URLs with or without fragments', async () => {
  const { classifySvgLinkHref, handleSvgPageLinkClick, rewriteSvgPageLinks } = await import('../src/shapes/svgPageLinks.ts')

  assert.deepEqual(classifySvgLinkHref('#theorem.2'), { anchor: 'theorem.2', externalHref: null })
  assert.deepEqual(classifySvgLinkHref('https://arxiv.org/abs/2401.00001#sec2'), {
    anchor: null,
    externalHref: 'https://arxiv.org/abs/2401.00001#sec2',
  })
  assert.deepEqual(classifySvgLinkHref('https://example.com/paper.pdf'), {
    anchor: null,
    externalHref: 'https://example.com/paper.pdf',
  })
  assert.deepEqual(classifySvgLinkHref('mailto:author@example.com'), {
    anchor: null,
    externalHref: 'mailto:author@example.com',
  })
  assert.deepEqual(classifySvgLinkHref('javascript:alert(1)'), { anchor: null, externalHref: null })

  const dom = new JSDOM(`<!doctype html><div id="wrap"><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
    <a id="local" xlink:href="#page.4" xlink:title="Page 4"><text>p.4</text></a>
    <a id="ext-frag" href="https://arxiv.org/abs/2401.00001#sec2"><text>arXiv</text></a>
    <a id="ext-plain" xlink:href="https://example.com/ref"><text>Ref</text></a>
    <a id="unsafe" href="javascript:alert(1)"><text>Bad</text></a>
    <a id="companion" href="manuscript.pdf#theorem.3.1" xlink:title="manuscript.pdf#theorem.3.1"><text>3.1</text></a>
    <a id="generated" href="supplement-page-98.svg.tmp#loc461" xlink:title="lemma.S7.3"><text>S7.3</text></a>
  </svg></div>`, { url: 'https://app.example.test/' })
  const previousElement = globalThis.Element
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: dom.window.Element })
  try {
    const wrap = dom.window.document.getElementById('wrap')!
    rewriteSvgPageLinks(wrap, dom.window.document)

    const local = dom.window.document.getElementById('local')!
    const extFrag = dom.window.document.getElementById('ext-frag')!
    const extPlain = dom.window.document.getElementById('ext-plain')!
    const unsafe = dom.window.document.getElementById('unsafe')!

    assert.equal(local.getAttribute('data-anchor'), 'page.4')
    assert.equal(local.getAttribute('data-href'), null)
    assert.equal(local.hasAttribute('xlink:href'), false)

    assert.equal(extFrag.getAttribute('data-anchor'), null, 'external URL with #fragment must not become a local anchor')
    assert.equal(extFrag.getAttribute('data-href'), 'https://arxiv.org/abs/2401.00001#sec2')
    assert.equal(extPlain.getAttribute('data-href'), 'https://example.com/ref')

    assert.equal(unsafe.getAttribute('data-anchor'), null)
    assert.equal(unsafe.getAttribute('data-href'), null)
    assert.equal(unsafe.style.cursor, '')

    const anchors: Array<[string, string]> = []
    const externals: string[] = []
    const clickOn = (el: Element) => {
      const evt = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'target', { value: el.querySelector('text') ?? el })
      return handleSvgPageLinkClick(evt, (id, title) => anchors.push([id, title]), url => externals.push(url))
    }

    assert.equal(clickOn(local), true)
    assert.deepEqual(anchors, [['page.4', 'Page 4']])
    assert.deepEqual(externals, [])

    assert.equal(clickOn(extFrag), true)
    assert.equal(clickOn(extPlain), true)
    assert.equal(clickOn(unsafe), false)
    assert.deepEqual(anchors, [['page.4', 'Page 4']])
    assert.deepEqual(externals, ['https://arxiv.org/abs/2401.00001#sec2', 'https://example.com/ref'])
    const documentCalls: unknown[] = []
    for (const id of ['companion', 'generated']) {
      const link = dom.window.document.getElementById(id)!
      const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'target', { value: link.querySelector('text') })
      handleSvgPageLinkClick(event, (anchor, title, target) => { documentCalls.push([anchor, title, target]); return true }, url => externals.push(url))
    }
    assert.deepEqual(documentCalls, [
      ['theorem.3.1', 'manuscript.pdf#theorem.3.1', 'manuscript'],
      ['loc461', 'lemma.S7.3', 'supplement'],
    ])
    assert.equal(externals.length, 2, 'known document targets stay inside the app')
    const legacy = dom.window.document.getElementById('generated')!
    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'target', { value: legacy.querySelector('text') })
    const attempts: string[] = []
    handleSvgPageLinkClick(event, (anchor) => { attempts.push(anchor); return anchor === 'S7.3' }, url => externals.push(url))
    assert.deepEqual(attempts, ['loc461', 'S7.3'], 'older source maps may resolve an unambiguous printed number')
    assert.equal(externals.length, 2)
  } finally {
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: previousElement })
    dom.window.close()
  }

  const browseIdleSource = readFileSync(new URL('../src/tools/BrowseTool/BrowseIdle.ts', import.meta.url), 'utf8')
  assert.match(browseIdleSource, /closest\('\[data-anchor\], \[data-href\]'\)/)
})

test('index editor implements markHistoryStoppingPoint and opens standalone chat document/file links in a tab', async () => {
  const dom = new JSDOM(`<!doctype html><div>
    <a id="doc-link" class="chat-link" data-doc-url="/docs/course/notes.html" href="/app/course/notes.html#intro">Intro notes</a>
    <span id="file-chip" class="ref-chip-doc" data-url="/api/file?path=%2Ftmp%2Ffigure.pdf">figure.pdf</span>
  </div>`, { url: 'https://app.example.test/' })
  ;(dom.window as unknown as { __TLDA_CONFIG__: Record<string, unknown> }).__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://app.example.test', ws: 'wss://app.example.test' },
    store: { http: 'https://app.example.test', ws: 'wss://app.example.test' },
    licenseKey: '',
  }
  const opened: Array<[string, string, string]> = []
  dom.window.open = ((url?: string | URL, target?: string, features?: string) => {
    opened.push([String(url ?? ''), String(target ?? ''), String(features ?? '')])
    return null
  }) as typeof dom.window.open

  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    return timer
  }) as typeof setInterval
  const RealBroadcastChannel = globalThis.BroadcastChannel
  if (RealBroadcastChannel) {
    globalThis.BroadcastChannel = class extends RealBroadcastChannel {
      constructor(name: string) {
        super(name)
        const unref = (this as unknown as { unref?: () => void }).unref
        unref?.call(this)
      }
    }
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })

  const { asEditorContextValue, createIndexEditor } = await import('../src/fleet/index-editor.ts')
  const { openChatFileCard, openChatPlaceLink } = await import('../src/shapes/fleet-chat-markdown-open.ts')

  const indexEditor = createIndexEditor()
  assert.equal(indexEditor.markHistoryStoppingPoint(), 'index-mark')

  const editor = asEditorContextValue(indexEditor)
  const docLink = dom.window.document.getElementById('doc-link')!
  const fileChip = dom.window.document.getElementById('file-chip')!

  assert.equal(openChatPlaceLink(editor, docLink), true)
  assert.equal(openChatFileCard(editor, fileChip), true)
  assert.equal(indexEditor.getCurrentPageShapes().length, 0, 'must not create invisible canvas shapes in index editor')
  assert.deepEqual(opened, [
    ['https://app.example.test/app/course/notes.html#intro', '_blank', 'noopener,noreferrer'],
    ['https://app.example.test/api/file?path=%2Ftmp%2Ffigure.pdf', '_blank', 'noopener,noreferrer'],
  ])
})
