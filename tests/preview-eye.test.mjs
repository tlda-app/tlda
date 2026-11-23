import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { JSDOM } from 'jsdom'

// The production module (src/previewEye.ts) in a DOM, with the reader's Link
// previews setting supplied as its profile would.
function load(html, mode = 'click') {
  const dom = new JSDOM(`<div id="root">${html}</div>`)
  const code = ts.transpileModule(readFileSync(new URL('../src/previewEye.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const setting = { linkPreview: mode }
  const exports = {}
  new Function('exports', 'require', 'Element', code)(exports, name => {
    assert.equal(name, './readabilityProfile')
    return { getReadabilityProfile: () => setting }
  }, dom.window.Element)
  const root = dom.window.document.getElementById('root')
  const fire = (target, type, init = {}) => {
    const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
    return event
  }
  return { ...exports, dom, root, setting, fire }
}

test('an eye goes before each outermost accepted link, once, and adds no text', () => {
  const m = load('<p>See <a id="a" href="/x">x <span class="doc-link" id="inner">y</span></a>, <span class="doc-link" id="d">Thm <b>1</b></span> and <a id="skip" href="#">no</a>.</p>')
  const text = m.root.textContent
  assert.equal(m.insertPreviewEyes(m.root, 'a[href], .doc-link', link => link.getAttribute('href') !== '#'), 2)
  assert.equal(m.insertPreviewEyes(m.root, 'a[href], .doc-link', link => link.getAttribute('href') !== '#'), 0, 'idempotent')
  const eyes = Array.from(m.root.querySelectorAll('.tlda-preview-eye'))
  assert.deepEqual(eyes.map(eye => eye.nextElementSibling.id), ['a', 'd'])
  for (const eye of eyes) {
    assert.equal(eye.tagName, 'SPAN')
    assert.equal(eye.getAttribute('role'), 'button')
    assert.equal(eye.getAttribute('aria-label'), 'Preview')
    assert.equal(eye.textContent, '')
  }
  assert.equal(m.root.textContent, text, 'the eye adds no text')
  assert.equal(m.previewEyeLink(eyes[1]).id, 'd')
  // A root that is itself a link gets its eye too.
  const lone = m.dom.window.document.createElement('a')
  lone.href = '/z'
  m.root.appendChild(lone)
  assert.equal(m.insertPreviewEyes(lone, 'a[href]'), 1)
  assert.equal(lone.previousElementSibling.className, 'tlda-preview-eye')
})

test('eyeTriggerOpens: a click always opens, resting opens only in Hover mode, anything else never', () => {
  const m = load('')
  assert.equal(m.eyeTriggerOpens('click', 'click'), true)
  assert.equal(m.eyeTriggerOpens('click', 'hover'), true)
  assert.equal(m.eyeTriggerOpens('hover', 'hover'), true)
  assert.equal(m.eyeTriggerOpens('hover', 'click'), false)
  for (const trigger of [undefined, null, '', 'mouseover', true]) {
    assert.equal(m.eyeTriggerOpens(trigger, 'hover'), false)
    assert.equal(m.eyeTriggerOpens(trigger, 'click'), false)
  }
  assert.equal(m.linkPreviewMode(), 'click')
  m.setting.linkPreview = 'hover'
  assert.equal(m.linkPreviewMode(), 'hover')
})

test('bound eyes open by the setting, close on leaving, and never press the link', () => {
  for (const mode of ['click', 'hover']) {
    const m = load('<p><a id="a" href="/x">words <i>here</i></a> <a id="b" class="other" href="/y">other</a></p>', mode)
    m.insertPreviewEyes(m.root, 'a[href]')
    const calls = []
    const unbind = m.bindPreviewEyes(m.root, 'a[href]:not(.other)', {
      open: (link, eye) => calls.push(['open', link.id, eye.className]),
      close: (link, _eye, related) => calls.push(['close', link.id, related?.id ?? null]),
    })
    const link = m.root.querySelector('#a')
    const eye = link.previousElementSibling
    let linkClicks = 0, linkDowns = 0
    link.addEventListener('click', () => linkClicks++)
    m.root.parentElement.addEventListener('pointerdown', () => linkDowns++)

    m.fire(link, 'mouseover')
    m.fire(link.querySelector('i'), 'mouseover')
    m.fire(link, 'mouseout', { relatedTarget: m.root })
    assert.deepEqual(calls, [], 'the words trigger nothing')

    m.fire(eye, 'mouseover')
    assert.deepEqual(calls, mode === 'hover' ? [['open', 'a', 'tlda-preview-eye']] : [])
    calls.length = 0
    m.fire(eye, 'mouseout', { relatedTarget: link })
    assert.deepEqual(calls, [['close', 'a', 'a']])
    calls.length = 0

    const down = new m.dom.window.Event('pointerdown', { bubbles: true, cancelable: true })
    eye.dispatchEvent(down)
    assert.equal(down.defaultPrevented, true, 'no selection or drag from the eye')
    assert.equal(linkDowns, 0)
    const click = m.fire(eye, 'click')
    assert.equal(click.defaultPrevented, true)
    assert.deepEqual(calls, [['open', 'a', 'tlda-preview-eye']], 'clicking the eye opens in either mode')
    assert.equal(linkClicks, 0)
    calls.length = 0

    // The link's own click is untouched.
    const linkClick = m.fire(link, 'click')
    assert.equal(linkClick.defaultPrevented, false)
    assert.equal(linkClicks, 1)
    assert.deepEqual(calls, [])

    // An eye whose link does not match the bound selector belongs to someone else.
    const other = m.root.querySelector('#b').previousElementSibling
    m.fire(other, 'mouseover')
    m.fire(other, 'click')
    assert.deepEqual(calls, [])

    unbind()
    m.fire(eye, 'click')
    m.fire(eye, 'mouseover')
    assert.deepEqual(calls, [], 'unbound')
  }
})
