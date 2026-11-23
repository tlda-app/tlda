import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectBridge, injectSlidesBridge } from './html-injector.mjs'

// Previews open from the eye the bridge puts before a link, never from the
// link's words (src/previewEye.ts).
function eyeOf(link) {
  const eye = link.previousElementSibling
  assert.ok(eye?.classList.contains('tlda-preview-eye'), `an eye stands before #${link.id}`)
  return eye
}

function hoverWords(link, MouseEvent, messages) {
  messages.length = 0
  link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  assert.equal(messages.some(m => m?.type === 'tlda-page-link-hover' || m?.type === 'tlda-doc-link-hover'), false,
    `resting on #${link.id}'s words previews nothing`)
}

function assertAllInlineScriptsCompile(html, label) {
  const dom = new JSDOM(html)
  try {
    const scripts = Array.from(dom.window.document.querySelectorAll('script:not([src])'))
    assert.ok(scripts.length > 0, `${label}: expected at least one inline script`)
    for (const [idx, script] of scripts.entries()) {
      assert.doesNotThrow(
        () => new Function(script.textContent || ''),
        `${label}: script #${idx} failed syntax check`,
      )
    }
  } finally {
    dom.window.close()
  }
}

test('injectBridge and injectSlidesBridge inline scripts compile without syntax or escape errors', () => {
  const chapterHtml = injectBridge(
    '<!doctype html><html><head></head><body><main><p data-source-line="12">hi</p></main></body></html>',
    '/docs/proj/',
  )
  assertAllInlineScriptsCompile(chapterHtml, 'injectBridge')

  const slidesHtml = injectSlidesBridge(
    '<!doctype html><html><head></head><body><div class="reveal"><div class="slides"><section id="s1" class="slide level2"><h2>One</h2></section></div></div></body></html>',
    { includeLibrary: false },
  )
  assertAllInlineScriptsCompile(slidesHtml, 'injectSlidesBridge')
})

test('injectSlidesBridge folds .library slides by default and keeps them visible when includeLibrary is true', () => {
  const raw = `<!doctype html><html><head></head><body><div class="reveal"><div class="slides">
<section id="placed" class="slide level2"><h2>Placed</h2></section>
<section id="parked" class="slide level2 library"><h2>Parked</h2></section>
</div></div></body></html>`

  const normal = injectSlidesBridge(raw)
  assert.match(normal, /<section id="parked" class="slide level2 library" data-visibility="hidden">/)

  const withLibrary = injectSlidesBridge(raw, { includeLibrary: true })
  assert.doesNotMatch(withLibrary, /<section id="parked"[^>]*data-visibility="hidden"/)
})

test('Quarto-relative document routes reach both hover and click as server-root routes', async () => {
  for (const inject of [injectBridge, injectSlidesBridge]) {
    const html = inject(`<!doctype html><html><head></head><body><div class="reveal"><div class="slides"><section>
      <a id="anchored" href="../docs/other/app/decks/lesson.html#people-like-them">Prior lesson</a>
      <a id="bare" href="../../docs/other/app/decks/lesson.html">Lesson</a>
      <a id="ordinary" href="../chapters/lesson.html#intro">Relative chapter</a>
    </section></div></div></body></html>`)
    const messages = []
    const dom = new JSDOM(html, {
      url: 'https://app.example.test/docs/current/decks/current.html?_tldaShape=shape%3Acurrent',
      runScripts: 'dangerously',
      beforeParse(win) {
        win.BroadcastChannel = class { postMessage() {} close() {} }
        win.ResizeObserver = class { observe() {} disconnect() {} }
        Object.defineProperty(win, 'parent', { value: { postMessage: message => messages.push(message) } })
      },
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      for (const [id, path, anchor] of [
        ['anchored', '/docs/other/app/decks/lesson.html', 'people-like-them'],
        ['bare', '/docs/other/app/decks/lesson.html', null],
        ['ordinary', '../chapters/lesson.html', 'intro'],
      ]) {
        const link = dom.window.document.getElementById(id)
        hoverWords(link, dom.window.MouseEvent, messages)
        eyeOf(link).dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
        assert.equal(messages.find(message => message.type === 'tlda-page-link-hover')?.eyeTrigger, 'hover')
        link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        for (const type of ['tlda-page-link-hover', 'tlda-navigate']) {
          const emitted = messages.filter(message => message.type === type)
          assert.equal(emitted.length, 1, `${inject.name}: ${id} ${type}`)
          assert.equal(emitted[0].targetPath, path)
          assert.equal(emitted[0].anchor, anchor)
        }
      }
    } finally { dom.window.close() }
  }
})

test('injectBridge emits anchorless /docs/... hover, preserves linkUrl.search on workspace links, and scrolls _tldaLine previews only', async () => {
  const html = injectBridge(
    `<!doctype html><html><head></head><body><main>
      <a id="doc-no-anchor" href="/docs/other-proj/chapters/ch1.html">Chapter 1</a>
      <a id="doc-app" href="/docs/other-proj/app/chapters/ch2.html">Chapter 2</a>
      <a id="abs-proj-link" href="http://localhost:5176/?project=deck-proj">Deck Project</a>
      <a id="ext-link" href="https://example.com/outside">External</a>
      <p id="line-10" data-source-line="10">Line ten</p>
      <p id="line-25" data-source-line="25" data-source-file="chapters/ch1.qmd">Line twenty-five</p>
    </main></body></html>`,
  )

  const messages = []
  const scrolled = []
  const dom = new JSDOM(html, {
    url: 'http://localhost:5176/?_tldaShape=shape%3A1&_tldaLine=25&_tldaLineFile=chapters%2Fch1.qmd#L25',
    runScripts: 'dangerously',
    beforeParse(win) {
      win.BroadcastChannel = class {
        postMessage() {}
        close() {}
      }
      win.ResizeObserver = class {
        observe() {}
        disconnect() {}
      }
      win.Element.prototype.scrollIntoView = function (opts) {
        scrolled.push({ id: this.id, opts })
      }
      Object.defineProperty(win, 'parent', {
        configurable: true,
        value: {
          postMessage(msg) {
            messages.push(msg)
          },
        },
      })
    },
  })

  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    const { document, MouseEvent } = dom.window
    assert.equal(scrolled.some(s => s.id === 'line-25'), true, 'initial _tldaLine scrolls to matching [data-source-line]')

    for (const [id, expectedPath, expectedFile] of [
      ['doc-no-anchor', '/docs/other-proj/chapters/ch1.html', 'ch1.html'],
      ['doc-app', '/docs/other-proj/app/chapters/ch2.html', 'ch2.html'],
    ]) {
      const link = document.getElementById(id)
      hoverWords(link, MouseEvent, messages)
      link.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
      assert.equal(messages.length, 0, `leaving #${id}'s words sends nothing`)
      const eye = eyeOf(link)
      eye.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 40, clientY: 50 }))
      const hover = messages.find(m => m?.type === 'tlda-page-link-hover')
      assert.ok(hover, `expected tlda-page-link-hover for #${id}`)
      assert.equal(hover.targetPath, expectedPath)
      assert.equal(hover.targetFile, expectedFile)
      assert.equal(hover.anchor, null)
      assert.equal(hover.eyeTrigger, 'hover')

      eye.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
      assert.ok(messages.some(m => m?.type === 'tlda-page-link-out'), `expected tlda-page-link-out for #${id}`)

      messages.length = 0
      const eyeClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      eye.dispatchEvent(eyeClick)
      assert.equal(eyeClick.defaultPrevented, true)
      assert.deepEqual(messages.map(m => [m.type, m.eyeTrigger]), [['tlda-page-link-hover', 'click']], `clicking #${id}'s eye previews and never navigates`)
    }

    // Absolute same-origin workspace link preserves ?project=deck-proj on click!
    messages.length = 0
    const absProj = document.getElementById('abs-proj-link')
    const clickEvt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    absProj.dispatchEvent(clickEvt)
    assert.equal(clickEvt.defaultPrevented, true)
    const nav = messages.find(m => m?.type === 'tlda-navigate')
    assert.ok(nav, 'absolute workspace link click emits tlda-navigate')
    assert.equal(nav.targetPath, '/?project=deck-proj')

    messages.length = 0
    document.getElementById('ext-link').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    assert.equal(messages.some(m => m?.type === 'tlda-page-link-hover'), false, 'external URLs do not emit page-link-hover')
    assert.equal(document.getElementById('ext-link').previousElementSibling?.classList.contains('tlda-preview-eye'), false, 'external URLs get no eye')
  } finally {
    dom.window.close()
  }

  // Non-preview canvas iframe without _tldaLine must NOT internally scroll even if URL carries #L25
  const canvasScrolled = []
  const canvasDom = new JSDOM(html, {
    url: 'http://localhost:5176/docs/cur-proj/chapters/cur.html?_tldaShape=shape%3A1#L25',
    runScripts: 'dangerously',
    beforeParse(win) {
      win.BroadcastChannel = class {
        postMessage() {}
        close() {}
      }
      win.ResizeObserver = class {
        observe() {}
        disconnect() {}
      }
      win.Element.prototype.scrollIntoView = function () {
        canvasScrolled.push(this.id)
      }
    },
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(canvasScrolled, [], 'main canvas iframe without _tldaLine never scrolls internally')
  } finally {
    canvasDom.window.close()
  }
})

test('injectSlidesBridge bindPageLinkNavigation handles cross-doc hover & primary click without double-posting split xrefs or touching prose', async () => {
  const html = injectSlidesBridge(
    `<!doctype html><html><head></head><body><div class="reveal"><div class="slides">
      <section id="s1" class="slide level2">
        <h2>Links</h2>
        <p id="prose">Plain tokens chat#10505947 and fleet:f6edd359 stay plain text.</p>
        <a id="cross-doc" href="/docs/course/chapters/bootstrap.html#sec-ci">Bootstrap CI</a>
        <a id="cross-doc-bare" href="/docs/course/chapters/bootstrap.html">Bootstrap Chapter</a>
        <a id="cross-proj" href="/?project=nsw-deck">NSW Deck</a>
        <a id="split-xref" class="quarto-xref" data-tlda-target-file="chapter-two.html" href="#fig-two">Split Fig</a>
        <a id="same-xref" class="quarto-xref" href="#fig-hist">Figure 1</a>
      </section>
    </div></div></body></html>`,
  )

  const messages = []
  const dom = new JSDOM(html, {
    url: 'http://localhost:5176/docs/course/decks/slides.html?_tldaShape=shape%3Adeck',
    runScripts: 'dangerously',
    beforeParse(win) {
      win.BroadcastChannel = class {
        postMessage() {}
        close() {}
      }
      win.ResizeObserver = class {
        observe() {}
        disconnect() {}
      }
      Object.defineProperty(win, 'parent', {
        configurable: true,
        value: {
          postMessage(msg) {
            messages.push(msg)
          },
        },
      })
    },
  })

  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    const { document, MouseEvent } = dom.window
    assert.equal(
      document.getElementById('prose').querySelectorAll('a').length,
      0,
      'plain-text chat#/fleet: tokens in slide prose are not linkified',
    )

    // Anchorless /docs/.../*.html hover in Reveal slide
    hoverWords(document.getElementById('cross-doc-bare'), MouseEvent, messages)
    eyeOf(document.getElementById('cross-doc-bare')).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    const bareHover = messages.find(m => m?.type === 'tlda-page-link-hover')
    assert.ok(bareHover, 'anchorless /docs/... link inside slide emits tlda-page-link-hover')
    assert.equal(bareHover.targetPath, '/docs/course/chapters/bootstrap.html')
    assert.equal(bareHover.anchor, null)

    // Anchored /docs/...#sec-ci hover + primary click
    const crossDoc = document.getElementById('cross-doc')
    hoverWords(crossDoc, MouseEvent, messages)
    eyeOf(crossDoc).dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 80, clientY: 90 }))
    const hover = messages.find(m => m?.type === 'tlda-page-link-hover')
    assert.ok(hover, 'deck cross-doc link emits tlda-page-link-hover')
    assert.equal(hover.targetPath, '/docs/course/chapters/bootstrap.html')
    assert.equal(hover.targetFile, 'bootstrap.html')
    assert.equal(hover.anchor, 'sec-ci')
    assert.equal(hover.eyeTrigger, 'hover')

    messages.length = 0
    eyeOf(crossDoc).dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
    assert.deepEqual(messages.map(m => m.type), ['tlda-page-link-out'])
    messages.length = 0
    const eyeClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    eyeOf(crossDoc).dispatchEvent(eyeClick)
    assert.deepEqual(messages.map(m => [m.type, m.eyeTrigger]), [['tlda-page-link-hover', 'click']], 'clicking the eye previews and never navigates')

    messages.length = 0
    const clickEvt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    crossDoc.dispatchEvent(clickEvt)
    assert.equal(clickEvt.defaultPrevented, true)
    const navs = messages.filter(m => m?.type === 'tlda-navigate')
    assert.equal(navs.length, 1, 'exactly one tlda-navigate emitted')
    assert.equal(navs[0].targetPath, '/docs/course/chapters/bootstrap.html')
    assert.equal(navs[0].anchor, 'sec-ci')

    // /?project=nsw-deck click emits tlda-navigate with targetPath '/?project=nsw-deck'
    messages.length = 0
    const projClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    document.getElementById('cross-proj').dispatchEvent(projClick)
    assert.equal(projClick.defaultPrevented, true)
    assert.equal(messages.find(m => m?.type === 'tlda-navigate')?.targetPath, '/?project=nsw-deck')

    // Split xref click does NOT double-post because bindSplitXrefNavigation calls preventDefault first
    messages.length = 0
    document.getElementById('split-xref').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    assert.equal(messages.filter(m => m?.type === 'tlda-navigate').length, 1, 'split-xref click posts once')

    // Local #fig quarto-xref keeps native tippy hover
    messages.length = 0
    document.getElementById('same-xref').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    assert.equal(
      messages.some(m => m?.type === 'tlda-page-link-hover'),
      false,
      'same-deck #fig quarto-xref keeps native Reveal/tippy behavior',
    )
    assert.equal(document.getElementById('same-xref').previousElementSibling?.classList.contains('tlda-preview-eye'), false, 'and gets no eye')
  } finally {
    dom.window.close()
  }
})
