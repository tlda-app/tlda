import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

test('a filed card opens only its displayed current local document', async () => {
  const dom = new JSDOM('', { url: 'https://example.test/' })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: { store: { http: 'https://store.invalid' }, database: { http: 'https://database.invalid' } },
  })
  const previous = globalThis.window
  globalThis.window = dom.window as unknown as Window & typeof globalThis
  try {
    const { filedSourcePath } = await import('../src/htmlSourceClick')
    for (const [source, output] of [['note.md', 'note.html'], ['proof.lean', 'proof.lean.html']]) {
      const props = { url: `/docs/paper/${output}`, source }
      const meta = { materializedDoc: 'paper', materializedFile: output, materializedProjectPath: source }
      const shown = new URL(props.url, dom.window.location.href)
      assert.equal(filedSourcePath({ props, meta }, 'paper', shown, false), source)
      assert.equal(filedSourcePath({ props, meta: {} }, 'paper', shown, true), source)
      assert.equal(filedSourcePath({ props: { ...props, source: 'different.md' }, meta: {} }, 'paper', shown, true), null)
      assert.equal(filedSourcePath({ props, meta: {} }, 'paper', shown, false), null)
      assert.equal(filedSourcePath({ props, meta: { ...meta, markdownPartState: 'filing' } }, 'paper', shown, false), null)
      assert.equal(filedSourcePath({ props, meta }, 'other-project', shown, true), null)
      assert.equal(filedSourcePath({ props, meta }, 'paper', new URL('/docs/paper/other.html', shown), true), null)
      for (const url of [`/docs/paper/history/shadow-1234567/quarto/${output}`, `https://example.org${props.url}`]) {
        assert.equal(filedSourcePath({ props: { ...props, url }, meta }, 'paper', new URL(url, shown), true), null)
      }
    }
  } finally {
    globalThis.window = previous
    dom.window.close()
  }
})

test('Cmd-click opens the clicked Quarto include through its current linked checkout and shows a calm status pill without window.alert on unmarked passages', async () => {
  const dom = new JSDOM(
    '<div class="scroll-page"><h2 data-source-line="10">First</h2></div>' +
      '<div class="scroll-page">' +
      '<p data-source-file="shared/a b.qmd" data-source-line="42" data-source-column="7">' +
      '<span id="passage">Second</span>' +
      '<a id="marked-link" href="https://example.test/inline">Inline Reference</a>' +
      '</p>' +
      '<div id="unmarked">Unmapped passage</div>' +
      '<a id="unmarked-link" href="https://example.test/reference">Reference</a>' +
      '</div>',
    { url: 'https://example.test/' },
  )
  const oldWindow = globalThis.window
  const oldFetch = globalThis.fetch
  const oldLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const calls: string[] = []
  const urls: string[] = []
  const alerts: string[] = []
  Object.assign(dom.window, {
    __TLDA_CONFIG__: { store: { http: 'https://store.invalid' }, database: { http: 'https://database.invalid' } },
    alert: (message: string) => alerts.push(message),
  })
  globalThis.window = dom.window as unknown as Window & typeof globalThis
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true })
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes('/api/preferences')) return Response.json({})
    calls.push(url)
    return Response.json({ sourceDir: `/linked-${calls.length}/deck` })
  }) as typeof fetch
  dom.window.HTMLAnchorElement.prototype.click = function () { urls.push(this.href) }
  const { attachHtmlSourceClick } = await import('../src/htmlSourceClick')
  const { showSourceJumpNotice } = await import('../src/texsync')
  const { registerBrowserSourceEditor } = await import('../src/sourceEditorJump')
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

    let markedAnchorDefaultPrevented: boolean | undefined
    const markedAnchor = dom.window.document.getElementById('marked-link')!
    markedAnchor.addEventListener('click', event => {
      markedAnchorDefaultPrevented = event.defaultPrevented
      event.preventDefault()
    }, { once: true })
    markedAnchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    assert.equal(markedAnchorDefaultPrevented, false, 'an <a href> inside a marked [data-source-line] block retains its native Cmd-click behavior')
    assert.equal(alerts.length, 0)
    assert.equal(calls.length, 0)

    const unmarked = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
    dom.window.document.getElementById('unmarked')!.dispatchEvent(unmarked)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 0, 'an unmarked passage cannot fall back to a different marked block')
    assert.equal(alerts.length, 0, 'window.alert must not be called on unmarked passages')
    const notice = dom.window.document.querySelector('[data-source-jump-notice="true"]')
    assert.ok(notice, 'an unmarked source gesture renders a calm status pill')
    assert.equal(notice?.getAttribute('role'), 'status')
    assert.match(notice?.textContent || '', /real-deck, decks\/main.qmd.*clicked passage has no source location/)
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

    // Cmd-Shift-click forwards alternate=true to openSource (routing to local editor when a browser editor is onScreen).
    const browserJumps: Array<{ file: string; line: number; column?: number }> = []
    const unregisterEditor = registerBrowserSourceEditor({
      projectName: () => 'real-deck',
      onScreen: () => true,
      jump: loc => browserJumps.push(loc),
    })
    try {
      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(browserJumps.length, 1)
      assert.deepEqual(browserJumps[0], { file: 'shared/a b.qmd', line: 42, column: 7 })

      target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true, shiftKey: true }))
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(urls[2], 'texsync://file/linked-3/deck/shared/a%20b.qmd:42:7', 'Cmd-Shift-click picks the alternate local editor')
    } finally {
      unregisterEditor()
    }

    globalThis.fetch = (async () => Response.json({ error: 'real-deck: no linked checkout on its machine' }, { status: 409 })) as typeof fetch
    target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(urls.length, 3, 'a missing binding cannot silently launch a relative path')
    assert.equal(alerts.length, 0, 'missing binding uses calm status pill instead of window.alert')
    const missingBindingNotice = dom.window.document.querySelector('[data-source-jump-notice="true"]')
    assert.match(missingBindingNotice?.textContent || '', /no linked checkout on its machine/)

    // Unmarked SVG/LaTeX region notice also updates the status pill without window.alert.
    showSourceJumpNotice('Could not open this passage in the source editor (svg-doc): The clicked passage has no source location in this rendered document.')
    assert.equal(alerts.length, 0)
    assert.match(dom.window.document.querySelector('[data-source-jump-notice="true"]')?.textContent || '', /svg-doc.*no source location/)
  } finally {
    detach()
    dom.window.close()
    globalThis.window = oldWindow
    globalThis.fetch = oldFetch
    if (oldLocalStorage) Object.defineProperty(globalThis, 'localStorage', oldLocalStorage)
  }
})
