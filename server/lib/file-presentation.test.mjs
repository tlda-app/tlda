import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectPublicationBridge, hasDocumentBridge } from './html-injector.mjs'
import { injectFileAppSwitch } from './presentation-switch.mjs'

const original = '<!doctype html><html><head><title>Course page</title></head><body><main id="content">Keep this page.</main></body></html>'

test('file-host App link maps the same static file and a URL course overrides its declaration', () => {
  const html = injectFileAppSwitch(original, 'static/book/chapters/sampling.html', 'course')
  const dom = new JSDOM(html, { url: 'https://pages.example.test/class/static/book/chapters/sampling.html?course=disposable&classroomToken=private', runScripts: 'dangerously' })
  const a = dom.window.document.querySelector('.presentation-mode-switch')
  const url = new URL(a.href)
  assert.equal(url.pathname, '/class/app.html')
  assert.equal(url.searchParams.get('location'), 'static/book/chapters/sampling.html')
  assert.equal(url.searchParams.get('course'), 'disposable')
  assert.equal(url.searchParams.has('classroomToken'), false)
  assert.equal(a.textContent, 'App')
  assert.equal(a.style.top, '12px')
  assert.equal(a.style.left, '12px')
  assert.equal(injectFileAppSwitch(html, 'static/book/chapters/sampling.html', 'course'), html)
  dom.window.close()
})

test('the embedded copy hides its native App link', () => {
  const html = injectFileAppSwitch(original, 'static/index.html', 'course')
  const dom = new JSDOM(html, { url: 'https://pages.example.test/static/index.html?_tldaShape=shape:page', runScripts: 'dangerously' })
  assert.equal(dom.window.document.querySelector('.presentation-mode-switch').hidden, true)
  dom.window.close()
})

test('publication bridge scripts leave native DOM unchanged and perform no transport or timers', () => {
  for (const source of [original, original.replace('<main', '<div class="reveal"><main').replace('</main>', '</main></div>')]) {
    const html = injectPublicationBridge(source)
    assert.ok(html.replace(/<!--tlda-publication-(head|body)-->[\s\S]*?<!--\/tlda-publication-\1-->/g, '') === source, 'only the inert scripts were added')
    assert.equal(hasDocumentBridge(html), true)
    assert.equal(injectPublicationBridge(html), html)
    const dom = new JSDOM(html, { url: 'https://pages.example.test/static/book/page.html', runScripts: 'outside-only' })
    const forbidden = () => { throw new Error('native bridge performed work') }
    Object.assign(dom.window, { fetch: forbidden, setTimeout: forbidden, setInterval: forbidden, XMLHttpRequest: forbidden, WebSocket: forbidden })
    dom.window.navigator.sendBeacon = forbidden
    const scripts = [...dom.window.document.querySelectorAll('script')]
    const before = dom.serialize()
    for (const script of scripts) dom.window.eval(script.textContent)
    assert.equal(dom.serialize(), before)
    dom.window.close()
  }
})
