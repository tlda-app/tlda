// DOM regression coverage: our handler against the real Radix
// ContextMenu.Trigger that tldraw wraps the canvas in. The unit tests exercise
// the helper's decision; this exercises the interaction that actually breaks —
// Radix's trigger calls event.preventDefault() unconditionally for every
// contextmenu in its subtree, so the only thing that can save a link is the
// event not reaching it.
//
// The native browser menu cannot be automated, and neither can Radix's own
// menu here: measured in this environment, the portal content never mounts, so
// a `[data-testid]` lookup for it returns null whether or not Radix handled the
// event. Asserting "no canvas menu" in jsdom therefore passes vacuously, and a
// check that cannot fail for the defect it names is worse than no check.
//
// What IS observable, and is the real discriminator, is whether the event was
// cancelled. Radix's trigger cancels every contextmenu it receives — that is
// how it replaces the native menu — so:
//   on a link      -> uncancelled, meaning the event never reached Radix;
//   on normal text -> cancelled, meaning it did reach Radix and the canvas
//                     menu owns that click.
// The second case is the control: a handler that swallowed everything would
// leave it uncancelled too and silently take the canvas menu away.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import ts from 'typescript'

import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import * as ContextMenu from '@radix-ui/react-context-menu'

import { allowNativeLinkContextMenu } from '../src/nativeLinkContextMenu.ts'

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return nextLoad(url, context)
  },
})

function mount() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://tlda.example.net/doc' })
  const { window } = dom
  for (const key of ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'Node', 'MouseEvent', 'Event', 'getComputedStyle', 'DocumentFragment']) {
    Reflect.set(globalThis, key, Reflect.get(window, key))
  }
  // Radix's trigger probes these; jsdom lacks them.
  Reflect.set(window.Element.prototype, 'hasPointerCapture', () => false)
  Reflect.set(window.Element.prototype, 'releasePointerCapture', () => {})
  Reflect.set(window.Element.prototype, 'setPointerCapture', () => {})
  if (!window.ResizeObserver) {
    Reflect.set(window, 'ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  }
  return dom
}

// The shape of the real thing: tldraw's Canvas sits inside ContextMenu.Trigger,
// and a fleet panel — with our handler on its root — renders inside the canvas,
// carrying message anchors of class `chat-link`.
function chatPointerProps() {
  const source = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  const file = ts.createSourceFile('FleetChatShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let panel: ts.JsxOpeningElement | undefined
  function visit(node: ts.Node) {
    if (ts.isJsxOpeningElement(node) && node.attributes.properties.some(attribute =>
      ts.isJsxAttribute(attribute) && attribute.name.getText(file) === 'onContextMenu'
      && attribute.initializer?.getText(file) === '{allowNativeLinkContextMenu}')) panel = node
    ts.forEachChild(node, visit)
  }
  visit(file)
  assert.ok(panel, 'Use the actual chat panel handlers')
  const handlers: Record<string, (event: React.PointerEvent) => void> = {}
  for (const attribute of panel.attributes.properties) {
    if (!ts.isJsxAttribute(attribute) || !['onPointerDown', 'onPointerUp'].includes(attribute.name.getText(file))) continue
    assert.ok(attribute.initializer && ts.isJsxExpression(attribute.initializer) && attribute.initializer.expression)
    const expression = attribute.initializer.expression.getText(file)
    handlers[attribute.name.getText(file)] = new Function('allowNativeLinkContextMenu',
      `return ${ts.transpile(`(${expression})`, { target: ts.ScriptTarget.ES2022 })}`)(allowNativeLinkContextMenu)
  }
  return handlers
}

function App({ onCanvasPointer }: { onCanvasPointer?: (event: React.PointerEvent) => void } = {}) {
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger dir="ltr">
        <div className="tl-canvas" style={{ width: 400, height: 300 }} onPointerDown={onCanvasPointer} onPointerUp={onCanvasPointer}>
          <div className="fleet-shape fleet-chat-shape" onContextMenu={allowNativeLinkContextMenu} {...chatPointerProps()}>
            <div className="chat-message">
              <a className="chat-link" href="https://tlda.example.net/api/health" id="link">
                the <code id="nested">health</code> endpoint
              </a>
            </div>
            <div id="plain">ordinary message text</div>
          </div>
          <div id="bare-canvas">canvas background</div>
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content data-testid="canvas-menu">
          <ContextMenu.Item>Cut</ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  )
}

async function rightClick(dom, id) {
  const el = dom.window.document.getElementById(id)
  assert.ok(el, `#${id} must be rendered`)
  const ev = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
  await act(async () => { el.dispatchEvent(ev) })
  return { cancelled: ev.defaultPrevented }
}

test('right-clicking a chat link leaves the native context-menu event uncancelled', async () => {
  const dom = mount()
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => { root.render(<App />) })

  const onLink = await rightClick(dom, 'link')
  assert.equal(onLink.cancelled, false, 'Radix must never see it: a cancelled event has no native menu')

  await act(async () => { root.unmount() })
})

test('right-clicking a nested child inside the link behaves the same', async () => {
  const dom = mount()
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => { root.render(<App />) })

  const onNested = await rightClick(dom, 'nested')
  assert.equal(onNested.cancelled, false)

  await act(async () => { root.unmount() })
})

// The control. Without this, a handler that stopped every contextmenu would
// look correct while having removed tldraw's menu from the whole canvas.
test('right-clicking non-link content still reaches the canvas menu', async () => {
  const dom = mount()
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => { root.render(<App />) })

  const onPlain = await rightClick(dom, 'plain')
  assert.equal(onPlain.cancelled, true, 'ordinary message text must still reach Radix, which cancels it')

  const onCanvas = await rightClick(dom, 'bare-canvas')
  assert.equal(onCanvas.cancelled, true, 'and so must the canvas background outside the panel')

  await act(async () => { root.unmount() })
})

test('right-link pointer presses and releases stay out of the canvas while other pointer traffic remains', async () => {
  const dom = mount()
  const root = createRoot(dom.window.document.getElementById('root')!)
  const received: string[] = []
  await act(async () => { root.render(<App onCanvasPointer={event => received.push(event.type)} />) })
  for (const [id, button] of [['link', 2], ['nested', 2], ['link', 0], ['link', 1], ['plain', 2], ['bare-canvas', 2]] as const) {
    received.length = 0
    const target = dom.window.document.getElementById(id)!
    for (const type of ['pointerdown', 'pointerup']) {
      const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button })
      await act(async () => { target.dispatchEvent(event) })
      assert.equal(event.defaultPrevented, false, 'Pointer handling must not cancel browser defaults')
    }
    assert.equal(received.length, button === 2 && (id === 'link' || id === 'nested') ? 0 : 2,
      `${id}, button ${button}: only right-pointer link gestures belong outside the canvas`)
  }
  await act(async () => { root.unmount() })
})

// The counterfactual, kept in the suite. The same tree WITHOUT our handler must
// cancel the right-click on the link — that is the defect Skip reported, and a
// suite that cannot reproduce it is not evidence the fix works.
function AppWithoutFix() {
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger dir="ltr">
        <div className="tl-canvas" style={{ width: 400, height: 300 }}>
          <div className="fleet-shape fleet-chat-shape">
            <a className="chat-link" href="https://tlda.example.net/api/health" id="link">
              the health endpoint
            </a>
          </div>
        </div>
      </ContextMenu.Trigger>
    </ContextMenu.Root>
  )
}

test('without the handler the link right-click is cancelled — the reported defect', async () => {
  const dom = mount()
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => { root.render(<AppWithoutFix />) })

  const onLink = await rightClick(dom, 'link')
  assert.equal(onLink.cancelled, true,
    'Radix cancels it with no handler in the way: this is why Copy Link disappears')

  await act(async () => { root.unmount() })
})
