import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { prepareHtmlHotUpdate } from '../server/lib/html-hot-update.mjs'
import { installHtmlHotUpdate } from './html-hot-update.mjs'
import vm from 'node:vm'

function page(content, calls = [], extra = '') {
  return `<!doctype html><html><head><title>Page</title>${extra}</head><body><main>${content}</main><script type="ojs-module-contents">${Buffer.from(JSON.stringify({ contents: calls })).toString('base64')}</script></body></html>`
}
function open(html) {
  const dom = new JSDOM(prepareHtmlHotUpdate(html), { url: 'https://example.test/docs/page.html' })
  const source = JSON.parse(dom.window.document.getElementById('tlda-hot-update-source').textContent)
  installHtmlHotUpdate(dom.window, source)
  return dom
}
const apply = (dom, html, options) => dom.window.__tldaHtmlUpdate.apply(prepareHtmlHotUpdate(html), options)

test('prose updates preserve the live identity and state of untouched sections', async () => {
  const dom = open(page('<section id="activity"><input value="original"></section><section id="text"><p>Before</p></section>'))
  try {
    const input = dom.window.document.querySelector('input')
    input.value = 'student state'
    const result = await apply(dom, page('<section id="activity"><input value="original"></section><section id="text"><p>After</p></section>'))
    assert.equal(result.applied, true)
    assert.equal(result.changed, 1)
    assert.equal(dom.window.document.querySelector('input'), input)
    assert.equal(input.value, 'student state')
    assert.equal(dom.window.document.querySelector('#text').textContent, 'After')
  } finally { dom.window.close() }
})

test('unchanged non-OJS cells survive prose edits in their own section', async () => {
  const cell = '<div class="cell" id="webr"><script type="webr-0-contents">x</script></div>'
  const dom = open(page(`<section id="one"><p>Before</p>${cell}</section>`))
  try {
    const live = dom.window.document.querySelector('#webr')
    live.appendChild(dom.window.document.createElement('canvas'))
    assert.equal((await apply(dom, page(`<section id="one"><p>After</p>${cell}</section>`))).applied, true)
    assert.equal(dom.window.document.querySelector('#webr'), live)
    assert.ok(live.querySelector('canvas'))
  } finally { dom.window.close() }
})

test('changed executable cells and changed styles require a replacement frame', async () => {
  for (const next of [page('<section id="one"><div class="cell" id="webr"><script type="webr-0-contents">new</script></div></section>'),
    page('<section id="one"><div class="cell" id="webr"><script type="webr-0-contents">old</script></div></section>', [], '<style>main{color:red}</style>')]) {
    const dom = open(page('<section id="one"><div class="cell" id="webr"><script type="webr-0-contents">old</script></div></section>'))
    try {
      const old = dom.window.document.querySelector('main').innerHTML
      assert.equal((await apply(dom, next)).applied, false)
      assert.equal(dom.window.document.querySelector('main').innerHTML, old)
    } finally { dom.window.close() }
  }
})

test('reorder, insertion and removal preserve the surviving live sections', async () => {
  const dom = open(page('<section id="a">A</section><section id="b">B</section>'))
  try {
    const a = dom.window.document.querySelector('#a')
    const b = dom.window.document.querySelector('#b')
    assert.equal((await apply(dom, page('<section id="b">B</section><section id="c">C</section><section id="a">A</section>'))).applied, true)
    assert.deepEqual([...dom.window.document.querySelector('main').children].map(n => n.id), ['b', 'c', 'a'])
    assert.equal(dom.window.document.querySelector('#a'), a)
    assert.equal(dom.window.document.querySelector('#b'), b)
    assert.equal((await apply(dom, page('<section id="a">A</section>'))).applied, true)
    assert.equal(dom.window.document.querySelector('main').children.length, 1)
  } finally { dom.window.close() }
})

test('superseded update cannot mutate the live document', async () => {
  const dom = open(page('<section id="a">old</section>'))
  try {
    assert.equal((await apply(dom, page('<section id="a">new</section>'), { isCurrent: () => false })).applied, false)
    assert.equal(dom.window.document.querySelector('#a').textContent, 'old')
  } finally { dom.window.close() }
})

test('unchanged OJS output stays live across target renumbering; replaced anonymous handles are deleted each time', async () => {
  const call = (source, cellName) => ({ source, cellName, inline: false, methodName: 'interpret' })
  const html = (text, id = 'ojs-cell-1') => page(`<section id="one"><p>${text}</p><div class="cell"><div id="${id}"></div></div></section>`, [call(text, id)])
  const dom = open(html('first'))
  const handles = []
  const runtime = { interpret(source, cellName) {
    const variable = { deleted: 0, delete() { this.deleted++ } }
    handles.push(variable)
    dom.window.document.getElementById(cellName).textContent = source
    return Promise.resolve([[variable]])
  } }
  try {
    dom.window.__tldaHtmlUpdate.observeOjs(runtime)
    await runtime.interpret('first', 'ojs-cell-1', false)
    const output = dom.window.document.querySelector('#ojs-cell-1')
    assert.equal((await apply(dom, html('first', 'ojs-cell-2'))).applied, true)
    assert.equal(dom.window.document.querySelector('#ojs-cell-2'), output)
    assert.equal(handles.length, 1)
    for (const text of ['second', 'third', 'fourth']) {
      assert.equal((await apply(dom, html(text, 'ojs-cell-2'))).applied, true)
      assert.equal(dom.window.document.querySelector('#ojs-cell-2').textContent, text)
    }
    assert.deepEqual(handles.map(v => v.deleted), [1, 1, 1, 0])
  } finally { dom.window.close() }
})

test('the boot hooks initial Quarto interpretation and stays inert on direct publications', () => {
  const source = page('<section id="a">Text</section>').replace('</body>', '<script>window._ojs.runtime.interpretFromScriptTags();</script></body>')
  const prepared = prepareHtmlHotUpdate(source, { publication: true })
  assert.match(prepared, /observeOjs\(window\._ojs\.runtime\);window\._ojs\.runtime\.interpretFromScriptTags\(\)/)
  assert.match(prepared, /has\("_tldaShape"\)/)
  assert.equal(prepareHtmlHotUpdate(prepared), prepared)
})

test('Reveal scroll wrappers and their section references survive prose patches', async () => {
  const html = text => page(`<section id="a"><p>${text}</p></section>`).replace('<main>', '<div class="reveal"><div class="slides">').replace('</main>', '</div></div>')
  const dom = open(html('before'))
  try {
    const doc = dom.window.document, section = doc.getElementById('a')
    const wrapper = doc.createElement('div'); wrapper.className = 'scroll-page'
    section.replaceWith(wrapper); wrapper.append(section)
    section.style.transform = 'scale(0.8)'; section.classList.add('present')
    assert.equal((await apply(dom, html('after'))).applied, true)
    assert.equal(doc.querySelector('.scroll-page'), wrapper)
    assert.equal(doc.getElementById('a'), section)
    assert.equal(section.textContent, 'after')
    assert.equal(section.classList.contains('present'), true)
    assert.equal(section.style.transform, 'scale(0.8)')
    assert.equal((await apply(dom, html('after').replace('id="a"', 'id="b"'))).applied, false)
  } finally { dom.window.close() }
})

test('malformed OJS metadata leaves the original page servable', () => {
  const html = page('<p>Text</p>').replace('eyJjb250ZW50cyI6W119', 'invalid-json')
  assert.equal(prepareHtmlHotUpdate(html), html)
})

test('generated helper scripts parse and publications stay inert without a canvas request', () => {
  const html = prepareHtmlHotUpdate(page('<p>Text</p>'), { publication: true })
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 1)
  const script = new vm.Script(scripts[0][1])
  script.runInNewContext({ URLSearchParams, location: { search: '' } })
  assert.throws(() => script.runInNewContext({ URLSearchParams, location: { search: '?_tldaShape=shape:test' } }), /window is not defined/)
})

test('overlapping OJS patches serialize before mutating the next revision', async () => {
  const html = text => page(`<section id="a"><div class="cell"><div id="ojs-cell-1"></div></div></section>`, [{ methodName: 'interpret', source: text, cellName: 'ojs-cell-1', inline: false }])
  const dom = open(html('one'))
  let release, started
  const running = new Promise(resolve => { started = resolve })
  const runtime = { async interpret(source) {
    if (source === 'two') { started(); await new Promise(resolve => { release = resolve }) }
    dom.window.document.getElementById('ojs-cell-1').textContent = source
    return [[{ delete() {} }]]
  } }
  try {
    dom.window.__tldaHtmlUpdate.observeOjs(runtime)
    await runtime.interpret('one')
    // Track the original call under the actual Quarto target name.
    await runtime.interpret('one', 'ojs-cell-1', false)
    const second = apply(dom, html('two')); await running
    const third = apply(dom, html('three'))
    release()
    assert.equal((await second).applied, true)
    assert.equal((await third).applied, true)
    assert.equal(dom.window.document.getElementById('ojs-cell-1').textContent, 'three')
  } finally { dom.window.close() }
})

test('Quarto controls needing boot listeners use the buffered path instead of becoming inert', async () => {
  for (const control of ['<button class="code-copy-button">Copy</button>', '<a class="quarto-xref" href="#a">Figure</a>']) {
    const dom = open(page(`<section id="a"><p>Before</p>${control}</section>`))
    try {
      const old = dom.window.document.getElementById('a')
      assert.equal((await apply(dom, page(`<section id="a"><p>After</p>${control}</section>`))).applied, false)
      assert.equal(dom.window.document.getElementById('a'), old)
      assert.equal(old.querySelector('p').textContent, 'Before')
    } finally { dom.window.close() }
  }
})
