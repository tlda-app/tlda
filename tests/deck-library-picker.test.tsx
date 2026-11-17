import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

test('Library choice buttons preserve values and dismiss with selection, Escape, focus exit, or outside pointer', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div><button id="outside">Outside</button>', { pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { DeckLibraryPicker } = await import('../src/shapes/DeckLibraryPicker')
  const root = createRoot(document.getElementById('root')!)
  const changes: string[] = []
  try {
    await act(async () => root.render(createElement(DeckLibraryPicker, {
      label: 'Library revision', title: 'Choose a revision', value: '', onChange: value => changes.push(value),
      choices: [{ value: '', label: 'Live head' }, { value: 'build-recorded', label: 'Recorded', group: 'Recorded builds' }],
    })))
    const trigger = document.querySelector<HTMLButtonElement>('[aria-expanded]')!
    const click = async (button: HTMLButtonElement) => act(async () => button.click())
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    await click(trigger)
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')
    const choices = Array.from(document.querySelectorAll<HTMLButtonElement>('.fleet-agents-mint-choice'))
    assert.equal(choices.length, 2)
    assert.equal(choices[0].getAttribute('aria-pressed'), 'true')
    await click(choices[1])
    assert.deepEqual(changes, ['build-recorded'])
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(document.activeElement, trigger)
    await click(trigger)
    await act(async () => trigger.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    await click(trigger)
    await act(async () => document.getElementById('outside')!.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true })))
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    await click(trigger)
    await act(async () => document.getElementById('outside')!.focus())
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(changes, ['build-recorded'], 'dismissing never changes the selected revision')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
