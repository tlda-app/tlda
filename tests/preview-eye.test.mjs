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

// Skip, on his iPhone: "I clicked the … eye on something … and the thing popped
// up and then I clicked off, and it didn't go away." A phone sends the leave
// path's `mouseout` only when the next tap lands on something it treats as
// clickable, so a tap elsewhere has to close the preview by itself.
function boundTouch(mode = 'click') {
  const m = load('<p><a id="a" href="/x">task</a></p><div id="preview"><span id="inside">preview</span></div><div id="elsewhere">log</div><textarea id="composer"></textarea>', mode)
  m.insertPreviewEyes(m.root, 'a[href]')
  const calls = []
  // The surface's own leave path: a press inside its preview keeps it.
  const unbind = m.bindPreviewEyes(m.root, 'a[href]', {
    open: link => calls.push(['open', link.id]),
    close: (link, _eye, related, dismiss) => {
      if (related?.closest('#preview')) return false
      calls.push(['close', link.id, related?.id ?? null, dismiss])
    },
  })
  const eye = m.root.querySelector('#a').previousElementSibling
  const pointer = (target, type, init = {}) => {
    const event = new m.dom.window.PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', clientX: 10, clientY: 10, ...init })
    target.dispatchEvent(event)
    return event
  }
  const tap = (target, init) => { pointer(target, 'pointerdown', init); pointer(target, 'pointerup', init) }
  return { m, calls, eye, pointer, tap, unbind, $: id => m.dom.window.document.getElementById(id) }
}

test('a tap on the eye opens its preview, though the chat sends no click after a tap', () => {
  for (const mode of ['click', 'hover']) {
    const t = boundTouch(mode)
    t.tap(t.eye)
    assert.deepEqual(t.calls, [['open', 'a']], `${mode}: the lift of a tap opens`)
    // Where a click does follow the tap, it does not open a second time.
    t.m.fire(t.eye, 'click')
    assert.deepEqual(t.calls, [['open', 'a']])
    t.calls.length = 0
    // A finger that moved was scrolling.
    t.pointer(t.eye, 'pointerdown', { clientX: 10, clientY: 10 })
    t.pointer(t.eye, 'pointerup', { clientX: 10, clientY: 60 })
    assert.deepEqual(t.calls.filter(c => c[0] === 'open'), [])
    t.unbind()
  }
})

test('a tap outside the eye closes the open preview; a tap inside the preview keeps it', () => {
  const t = boundTouch()
  t.tap(t.eye)
  t.calls.length = 0
  t.tap(t.$('inside'))
  assert.deepEqual(t.calls, [], 'pressing inside the preview keeps it')
  t.tap(t.$('elsewhere'))
  assert.deepEqual(t.calls, [['close', 'a', 'elsewhere', true]])
  t.calls.length = 0
  t.tap(t.$('elsewhere'))
  assert.deepEqual(t.calls, [], 'nothing open, nothing to close')
  // The composer is outside too: pressing it closes the preview and is not
  // itself prevented, so the field takes focus and its keys as before.
  t.tap(t.eye)
  t.calls.length = 0
  const down = t.pointer(t.$('composer'), 'pointerdown')
  assert.equal(down.defaultPrevented, false)
  assert.deepEqual(t.calls, [['close', 'a', 'composer', true]])
  // A mouse press outside closes the same way.
  t.tap(t.eye)
  t.calls.length = 0
  t.pointer(t.$('elsewhere'), 'pointerdown', { pointerType: 'mouse' })
  assert.deepEqual(t.calls, [['close', 'a', 'elsewhere', true]])
  t.unbind()
})

test('Esc closes the open preview, and leaves typing alone otherwise', () => {
  const t = boundTouch()
  t.m.fire(t.eye, 'click')
  t.calls.length = 0
  const key = (k) => {
    const event = new t.m.dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
    t.$('composer').dispatchEvent(event)
    return event
  }
  assert.equal(key('a').defaultPrevented, false)
  assert.deepEqual(t.calls, [])
  key('Escape')
  assert.deepEqual(t.calls, [['close', 'a', null, true]])
  t.calls.length = 0
  t.unbind()
  t.m.fire(t.eye, 'click')
  t.tap(t.$('elsewhere'))
  key('Escape')
  assert.deepEqual(t.calls, [], 'unbound')
})

// Resting on the eye waits, so a passing pointer opens nothing; a click or a
// tap is the reader asking, so it opens at once. The surface learns which.
test('the eye tells the surface its trigger, and only resting waits', () => {
  const m = load('<p><a id="a" href="/x">x</a></p>', 'hover')
  m.insertPreviewEyes(m.root, 'a[href]')
  const triggers = []
  const unbind = m.bindPreviewEyes(m.root, 'a[href]', { open: (_link, _eye, trigger) => triggers.push(trigger), close: () => {} })
  const eye = m.root.querySelector('#a').previousElementSibling
  m.fire(eye, 'mouseover')
  m.fire(eye, 'click')
  for (const type of ['pointerdown', 'pointerup']) {
    eye.dispatchEvent(new m.dom.window.PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', clientX: 10, clientY: 10 }))
  }
  assert.deepEqual(triggers, ['hover', 'click', 'click'])
  unbind()
  assert.equal(m.eyeOpenDelayMs('hover', 500), 500)
  assert.equal(m.eyeOpenDelayMs('click', 500), 0)
  assert.equal(m.eyeOpenDelayMs('hover', 300), 300)
  assert.equal(m.eyeOpenDelayMs('click', 300), 0)
})
