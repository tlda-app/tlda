import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

test('Cmd-click opens the clicked Quarto include through its current linked checkout', async () => {
  const dom = new JSDOM('<div class="scroll-page"><h2 data-source-line="10">First</h2></div><div class="scroll-page"><p data-source-file="shared/a b.qmd" data-source-line="42" data-source-column="7"><span id="passage">Second</span></p><div id="unmarked">Unmapped passage</div><a id="unmarked-link" href="https://example.test/reference">Reference</a></div>')
  const oldWindow = globalThis.window
  const oldFetch = globalThis.fetch
  const calls: string[] = []
  const urls: string[] = []
  const alerts: string[] = []
  Object.assign(dom.window, {
    __TLDA_CONFIG__: { store: { http: 'https://store.invalid' }, database: { http: 'https://database.invalid' } },
    alert: (message: string) => alerts.push(message),
  })
  globalThis.window = dom.window as unknown as Window & typeof globalThis
  globalThis.fetch = (async (url: string) => {
    calls.push(url)
    return Response.json({ sourceDir: `/linked-${calls.length}/deck` })
  }) as typeof fetch
  dom.window.HTMLAnchorElement.prototype.click = function () { urls.push(this.href) }
  const { attachHtmlSourceClick } = await import('../src/htmlSourceClick')
  const detach = attachHtmlSourceClick(dom.window.document, 'real-deck', 'decks/main.qmd')
  try {
    const target = dom.window.document.getElementById('passage')!
    target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    assert.equal(calls.length, 0, 'ordinary document interaction is unchanged')
    let anchorDefaultPrevented: boolean | undefined
    const anchor = dom.window.document.getElementById('unmarked-link')!
    anchor.addEventListener('click', event => {
      anchorDefaultPrevented = event.defaultPrevented
      event.preventDefault() // JSDOM cannot perform the browser's native navigation.
    }, { once: true })
    anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    assert.equal(anchorDefaultPrevented, false, 'an unmarked anchor retains its native Cmd-click behavior')
    assert.equal(alerts.length, 0, 'an unmarked link is not an unresolved source gesture')
    assert.equal(calls.length, 0, 'an unmarked link does not query a source binding')
    const unmarked = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
    dom.window.document.getElementById('unmarked')!.dispatchEvent(unmarked)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 0, 'an unmarked passage cannot fall back to a different marked block')
    assert.equal(alerts.length, 1, 'an unmarked source gesture cannot silently disappear')
    assert.match(alerts[0], /real-deck, decks\/main.qmd.*clicked passage has no source location/)
    assert.equal(unmarked.defaultPrevented, true, 'an unresolved source gesture is handled without following another action')
    const jump = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
    target.dispatchEvent(jump)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(jump.defaultPrevented, true)
    assert.deepEqual(calls, ['https://store.invalid/api/projects/real-deck/directory'])
    assert.equal(urls[0], 'texsync://file/linked-1/deck/shared/a%20b.qmd:42:7')
    target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(urls[1], 'texsync://file/linked-2/deck/shared/a%20b.qmd:42:7', 'a moved binding is not cached forever')
    globalThis.fetch = (async () => Response.json({ error: 'real-deck: no linked checkout on its machine' }, { status: 409 })) as typeof fetch
    target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(urls.length, 2, 'a missing binding cannot silently launch a relative path')
    assert.match(alerts[1], /no linked checkout on its machine/)
  } finally {
    detach()
    dom.window.close()
    globalThis.window = oldWindow
    globalThis.fetch = oldFetch
  }
})
