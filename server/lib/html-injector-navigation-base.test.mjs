import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { injectBridge } from './html-injector.mjs'

const transport = 'https://viewer.test/docs/course/index.html?_tldaShape=shape:page&token=viewer-placeholder&classroomToken=classroom-placeholder&tab=one#start'
const page = '<html><head></head><body><a href="#topic">Topic</a><a href="next.html#next">Next</a><img src="../figs/a.svg"></body></html>'

function render(html = page, url = transport, install = true) {
  const dom = new JSDOM(injectBridge(html), { url, runScripts: 'outside-only' })
  if (install) {
    const script = [...dom.window.document.scripts].find(s => s.textContent.includes('credentialFreeNavigationBase'))
    if (script) dom.window.eval(script.textContent)
  }
  return dom
}

// Exact native Quarto index-link rewrite from the retained book runtime.
// Resolving .href, rather than getAttribute, copies the document query first.
function quartoIndexLinks(window) {
  const links = window.document.querySelectorAll('a')
  for (let i = 0; i < links.length; i++) {
    if (links[i].href) {
      links[i].dataset.originalHref = links[i].href
      links[i].href = links[i].href.replace(/\/index\.html/, '/')
    }
  }
}

test('native Quarto links omit URL credentials while iframe transport and resources remain intact', () => {
  const before = render(page, transport, false)
  const after = render()
  try {
    const image = before.window.document.querySelector('img').src
    quartoIndexLinks(before.window)
    const leaked = new URL(before.window.document.querySelector('a').href)
    assert.equal(leaked.searchParams.get('token'), 'viewer-placeholder', 'counterfactual reproduces the actual native rewrite leak')
    quartoIndexLinks(after.window)
    const anchor = after.window.document.querySelector('a')
    for (const value of [anchor.href, anchor.dataset.originalHref]) {
      const url = new URL(value)
      assert.equal(url.searchParams.has('token'), false)
      assert.equal(url.searchParams.has('classroomToken'), false)
      assert.equal(url.searchParams.get('tab'), 'one')
      assert.equal(url.hash, '#topic')
    }
    assert.equal(after.window.location.href, transport, 'authenticated iframe transport/reload URL is untouched')
    assert.equal(after.window.document.querySelector('img').src, image, 'relative asset path is unchanged')
    assert.equal(after.window.document.querySelectorAll('a')[1].href, before.window.document.querySelectorAll('a')[1].href, 'cross-chapter path is unchanged')
  } finally { before.window.close(); after.window.close() }
})

test('an authored base remains authoritative and unmodified', () => {
  const html = page.replace('<head>', '<head><base href="https://assets.example/course/">')
  const dom = render(html)
  try {
    assert.equal(dom.window.document.querySelectorAll('base').length, 1)
    assert.equal(dom.window.document.baseURI, 'https://assets.example/course/')
    assert.equal(dom.window.document.querySelector('img').src, 'https://assets.example/figs/a.svg')
  } finally { dom.window.close() }
})

test('ordinary standalone visits and credential-free embeds keep their base unchanged', () => {
  for (const url of ['https://viewer.test/docs/course/index.html?token=viewer-placeholder', 'https://viewer.test/docs/course/index.html?_tldaShape=shape:page']) {
    const dom = render(page, url)
    try {
      assert.equal(dom.window.document.querySelectorAll('base').length, 0)
      assert.equal(dom.window.document.baseURI, url)
    } finally { dom.window.close() }
  }
})
