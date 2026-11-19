import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectPublicationBridge, hasDocumentBridge } from './html-injector.mjs'
import { injectFileAppSwitch } from './presentation-switch.mjs'
import { lastBodyCloseIndex } from './html-body.mjs'
import { patchStagedTreeForDestination, refreshPublishedSiteReader } from './publish-copy.mjs'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const original = '<!doctype html><html><head><title>Course page</title></head><body><main id="content">Keep this page.</main></body></html>'

test('publication controls use the last body close regardless of case', () => {
  for (const ending of ['</body>', '</BODY>', '</BoDy>']) {
    const source = `<html><head></head><body><script>const template = "</BODY>"</script>${ending}</html>`
    assert.equal(lastBodyCloseIndex(source), source.lastIndexOf(ending))
    const switched = injectFileAppSwitch(source, 'static/index.html', 'course')
    assert.ok(switched.endsWith(`<!--/tlda-file-app-switch-->${ending}</html>`))
    const bridged = injectPublicationBridge(source)
    assert.ok(bridged.endsWith(`<!--/tlda-publication-body-->${ending}</html>`))
  }
  assert.equal(lastBodyCloseIndex('<p>No body tag</p>'), -1)
})

test('course reconciliation decorates placed pages while retaining issued App links byte-for-byte', async () => {
  const root = await mkdtemp(join(tmpdir(), 'publication-decoration-'))
  try {
    await mkdir(join(root, 'static/book'), { recursive: true })
    await writeFile(join(root, 'app.html'), 'installed app')
    await writeFile(join(root, 'static/index.html'), original)
    const issued = original.replace('</body>', '<a href="../../app.html">App</a></body>')
    await writeFile(join(root, 'static/book/issued.html'), issued)
    await writeFile(join(root, 'static/book/placed.html'), original)
    await writeFile(join(root, 'static/book/tlda-manifest.json'), JSON.stringify({
      version: 1, kind: 'tlda', pages: [{ file: 'issued.html' }, { file: 'placed.html' }],
    }))
    await writeFile(join(root, 'manifest.json'), JSON.stringify({ documents: {
      course: { classroomCourseId: 'course', pages: 3, pageFiles: [] },
    } }))
    execFileSync('git', ['init', root], { stdio: 'ignore' })
    execFileSync('git', ['-C', root, 'add', '.'])
    await refreshPublishedSiteReader(root, { decorateFiles: ['static/book/placed.html'] })
    assert.equal(await readFile(join(root, 'static/book/issued.html'), 'utf8'), issued)
    assert.equal(await readFile(join(root, 'static/index.html'), 'utf8'), original)
    assert.match(await readFile(join(root, 'static/book/placed.html'), 'utf8'), /data-tlda-file-app-switch/)
    // Positive control: this input would be changed by the ordinary full refresh.
    await refreshPublishedSiteReader(root)
    assert.notEqual(await readFile(join(root, 'static/book/issued.html'), 'utf8'), issued)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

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

test('a posted deck whose marked head predates the standalone layout style gains it', () => {
  const deck = original.replace('<main', '<div class="reveal"><main').replace('</main>', '</main></div>')
  const current = injectPublicationBridge(deck)
  const style = /<style id="tlda-standalone-deck-layout">[\s\S]*?<\/style>\n/.exec(current)[0]
  const posted = current.replace(style, '')
  assert.equal(posted.includes('tlda-standalone-deck-layout">'), false)
  assert.equal(injectPublicationBridge(posted), current)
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

test('injectPublicationBridge folds .library slides and unstretches r-stretch figures idempotently', () => {
  const rawDeck = '<!doctype html><html><head><title>Deck</title></head><body>'
    + '<div class="reveal"><div class="slides">'
    + '<section id="california" class="slide level2"><h2>Causality in California?</h2>'
    + '<img data-src="plot.png" style="width:100.0%" class="r-stretch quarto-figure-center">'
    + '<video src="clip.mp4" class="stretch"></video></section>'
    + '<section id="spare" class="slide level2 library"><h2>Library Slide</h2></section>'
    + '</div></div></body></html>'
  const bridged = injectPublicationBridge(rawDeck)
  assert.doesNotMatch(bridged, /\br-stretch\b|\bstretch\b/)
  assert.match(bridged, /class="quarto-figure-center"/)
  assert.match(bridged, /<section id="spare" class="slide level2 library" data-visibility="hidden">/)
  assert.equal(injectPublicationBridge(bridged), bridged)
})

test('refreshPublishedSiteReader writes hash-preserving app/<rel> redirects and strips student-output leaks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'publication-app-redirects-'))
  try {
    await mkdir(join(root, 'static/book/decks'), { recursive: true })
    await writeFile(join(root, 'app.html'), 'installed app')
    await writeFile(join(root, 'static/index.html'), original)
    await writeFile(join(root, 'static/book/index.html'), original)
    const rawDeck = '<!doctype html><html><head><title>Sampling II</title></head><body>'
      + '<!-- private author note -->'
      + '<div class="reveal"><div class="slides">'
      + '<section id="california" class="slide level2"><h2>California</h2>'
      + '<p><span class="agent-new">Highlighted prose</span></p>'
      + '<img src="fig.png" class="r-stretch"></section>'
      + '<section id="bank" class="slide level2 library"><h2>Unused</h2></section>'
      + '</div></div></body></html>'
    await writeFile(join(root, 'static/book/decks/ordinary-sampling-ii-nov17.html'), rawDeck)
    await writeFile(join(root, 'static/book/tlda-manifest.json'), JSON.stringify({
      version: 1, kind: 'tlda',
      pages: [{ file: 'index.html' }, { file: 'decks/ordinary-sampling-ii-nov17.html', variant: 'slides' }],
    }))
    await writeFile(join(root, 'manifest.json'), JSON.stringify({
      documents: { course: { classroomCourseId: 'qtm285', pages: 3, pageFiles: [] } },
    }))
    execFileSync('git', ['init', root], { stdio: 'ignore' })
    execFileSync('git', ['-C', root, 'add', '.'])
    const refreshed = await refreshPublishedSiteReader(root)
    assert.ok(refreshed.files.includes('app/index.html'))
    assert.ok(refreshed.files.includes('app/book/index.html'))
    assert.ok(refreshed.files.includes('app/book/decks/ordinary-sampling-ii-nov17.html'))

    const deckRedirect = await readFile(join(root, 'app/book/decks/ordinary-sampling-ii-nov17.html'), 'utf8')
    const dom = new JSDOM(deckRedirect, {
      url: 'https://qtm285.github.io/app/book/decks/ordinary-sampling-ii-nov17.html#/california',
      runScripts: 'outside-only',
    })
    let replacedTo = null
    dom.window.eval(`const location = { replace: url => { window.__replaced = url } }; ${dom.window.document.querySelector('script').textContent}`)
    replacedTo = dom.window.__replaced
    dom.window.close()
    assert.equal(replacedTo, '../../../app.html?location=static%2Fbook%2Fdecks%2Fordinary-sampling-ii-nov17.html&course=qtm285#/california')

    const decoratedDeck = await readFile(join(root, 'static/book/decks/ordinary-sampling-ii-nov17.html'), 'utf8')
    assert.doesNotMatch(decoratedDeck, /agent-new|private author note|\br-stretch\b/)
    assert.match(decoratedDeck, /Highlighted prose/)
    assert.match(decoratedDeck, /id="bank"[^>]*data-visibility="hidden"/)
    assert.match(decoratedDeck, /<!--tlda-publication-head-->/)
    assert.match(decoratedDeck, /<!--tlda-file-app-switch-->/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('patchStagedTreeForDestination refuses staged HTML carrying unstripped .agent-new, unhidden .library, or author comments', async () => {
  for (const [badHtml, pattern] of [
    ['<html><body><p><span class="agent-new">draft</span></p></body></html>', /\.agent-new/],
    ['<html><body><div class="reveal"><div class="slides"><section id="s" class="slide level2 library"><h2>Lib</h2></section></div></div></body></html>', /\.library/],
    ['<html><body><!-- private comment --><p>ok</p></body></html>', /unstripped HTML comment/],
  ]) {
    const staging = await mkdtemp(join(tmpdir(), 'publication-gate-'))
    try {
      await mkdir(join(staging, 'static/book'), { recursive: true })
      await writeFile(join(staging, 'static/book/page.html'), badHtml)
      await assert.rejects(
        patchStagedTreeForDestination({ staging, distDir: join(staging, 'no-dist'), configDir: join(staging, 'no-config') }),
        pattern,
      )
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }
})
