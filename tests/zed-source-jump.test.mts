import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

test('Cmd-click jumps to Zed file:line on marked HTML and SVG regions, and shows a calm status pill without window.alert on unmarked regions', async () => {
  const dom = new JSDOM(`
    <div class="scroll-page">
      <p data-source-file="chapters/intro a#1.qmd" data-source-line="42" data-source-column="5">
        <span id="marked-span">Marked prose</span>
        <a id="marked-link" href="https://example.test/inside">Inline Link</a>
      </p>
      <div id="data-line-el" data-line="88">Alt line attr</div>
      <div id="unmarked">Unmapped prose</div>
    </div>
  `)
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
    return Response.json({ sourceDir: `/Users/skip/work/book-${calls.length}` })
  }) as typeof fetch
  dom.window.HTMLAnchorElement.prototype.click = function () {
    urls.push(this.href)
  }

  const {
    attachHtmlSourceClick,
    formatZedFileUrl,
    handleSvgSourceClick,
  } = await import('../src/zedSourceJump')

  assert.equal(
    formatZedFileUrl('/Users/skip/work/my file#1.qmd', 42, 5),
    'zed://file/Users/skip/work/my%20file%231.qmd:42:5',
  )

  const detach = attachHtmlSourceClick(dom.window.document, 'book-proj', 'chapters/main.qmd')
  try {
    const markedSpan = dom.window.document.getElementById('marked-span')!

    // 1. Plain click does nothing.
    markedSpan.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    assert.equal(calls.length, 0)
    assert.equal(urls.length, 0)

    // 2. Cmd-click on an <a href> inside a marked paragraph leaves native link behavior untouched.
    let linkDefaultPrevented: boolean | undefined
    const markedLink = dom.window.document.getElementById('marked-link')!
    markedLink.addEventListener('click', ev => {
      linkDefaultPrevented = ev.defaultPrevented
      ev.preventDefault()
    }, { once: true })
    markedLink.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    assert.equal(linkDefaultPrevented, false, 'inline <a href> inside marked block is not hijacked')
    assert.equal(calls.length, 0)
    assert.equal(alerts.length, 0)

    // 3. Cmd-click on an unmarked passage shows a calm status pill and never calls window.alert.
    const unmarked = dom.window.document.getElementById('unmarked')!
    const unmarkedEv = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
    unmarked.dispatchEvent(unmarkedEv)
    assert.equal(unmarkedEv.defaultPrevented, true)
    assert.equal(alerts.length, 0, 'window.alert must never be called')
    const notice = dom.window.document.querySelector('[data-source-jump-notice="true"]')
    assert.ok(notice, 'calm status pill is rendered')
    assert.equal(notice?.getAttribute('role'), 'status')
    assert.match(notice?.textContent || '', /No source line mapped/)

    // 4. Cmd-click on marked HTML opens zed://file/...:line:col.
    const jumpEv = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
    markedSpan.dispatchEvent(jumpEv)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(jumpEv.defaultPrevented, true)
    assert.equal(urls[0], 'zed://file/Users/skip/work/book-1/chapters/intro%20a%231.qmd:42:5')

    // 5. Ctrl-click on data-line attribute falls back to page sourceFile.
    const dataLineEl = dom.window.document.getElementById('data-line-el')!
    dataLineEl.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(urls[1], 'zed://file/Users/skip/work/book-2/chapters/main.qmd:88')

    // 6. SVG synctex Cmd-click opens zed://file/... when mapped and shows calm notice when unmapped.
    const svgHit = await handleSvgSourceClick(
      'book-proj',
      2,
      0.5,
      800,
      (page, y) => (page === 2 && y === 400 ? { file: 'tex/lecture1.tex', line: 123 } : null),
      { doc: dom.window.document },
    )
    assert.equal(svgHit.ok, true)
    assert.equal(urls[2], 'zed://file/Users/skip/work/book-3/tex/lecture1.tex:123')

    const svgMiss = await handleSvgSourceClick(
      'book-proj',
      2,
      0.1,
      800,
      () => null,
      { doc: dom.window.document },
    )
    assert.equal(svgMiss.ok, false)
    assert.equal(alerts.length, 0)

    // 7. Missing local checkout shows calm notice without window.alert.
    globalThis.fetch = (async () => Response.json({ error: 'no checkout' }, { status: 409 })) as typeof fetch
    markedSpan.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(alerts.length, 0)
    const unboundNotice = dom.window.document.querySelector('[data-source-jump-notice="true"]')
    assert.match(unboundNotice?.textContent || '', /No local checkout bound for book-proj/)
  } finally {
    detach()
    dom.window.close()
    globalThis.window = oldWindow
    globalThis.fetch = oldFetch
  }
})
