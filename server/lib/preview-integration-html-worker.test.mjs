import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectSlidesBridge } from './html-injector.mjs'
import { instrumentStaticHalfHtml } from './preview-integration-html-worker.mjs'

const deck = links => `<!doctype html><html><head></head><body><div class="reveal"><div class="slides">
<section id="here" class="slide level2"><h2>Here</h2>${links}</section></div></div></body></html>`

// Hrefs as a member deck's Quarto build emits them: the authored app route
// relativized against the output root, the authored plain route, and the
// course-relative path.
const LINKS = [
  ['app-route', '../docs/georgia-oct29/app/decks/georgia-oct29.html#people-like-them', '/docs/georgia-oct29/app/decks/georgia-oct29.html'],
  ['plain-route', '/docs/georgia-oct29/decks/georgia-oct29.html', '/docs/georgia-oct29/decks/georgia-oct29.html'],
  ['course-relative', 'georgia-oct29.html#people-like-them', 'georgia-oct29.html'],
]

async function appTargetPaths(html) {
  const messages = []
  const dom = new JSDOM(injectSlidesBridge(html), {
    url: 'https://app.example.test/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html?_tldaShape=shape%3Acurrent',
    runScripts: 'dangerously',
    beforeParse(win) {
      win.BroadcastChannel = class { postMessage() {} close() {} }
      win.ResizeObserver = class { observe() {} disconnect() {} }
      Object.defineProperty(win, 'parent', { value: { postMessage: message => messages.push(message) } })
    },
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    const out = {}
    for (const [id] of LINKS) {
      messages.length = 0
      dom.window.document.getElementById(id).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      out[id] = messages.find(message => message.type === 'tlda-navigate')?.targetPath
    }
    return out
  } finally { dom.window.close() }
}

test('one cross-deck href reaches its deck in the app render and in the static render', async () => {
  const source = deck(LINKS.map(([id, href]) => `<a id="${id}" href="${href}">Georgia</a>`).join('\n'))

  // App render: the bridge hands the canvas a document route for each form.
  // (A course-relative path is mapped to its book member by bookMemberLinkPath.)
  const app = await appTargetPaths(source)
  for (const [id, , expected] of LINKS) assert.equal(app[id], expected, `app ${id}`)

  // Static render: the instrumented static half, as the class site serves it.
  const staticDir = mkdtempSync(join(tmpdir(), 'tlda-static-links-'))
  try {
    const write = (file, text) => { mkdirSync(dirname(join(staticDir, file)), { recursive: true }); writeFileSync(join(staticDir, file), text) }
    write('index.html', '<!doctype html><html><body></body></html>')
    write('book/decks/nsw-precision-nov05.html', source)
    write('book/decks/georgia-oct29.html', deck(''))
    const pages = [
      { file: 'book/decks/nsw-precision-nov05.html', variant: 'slides', title: 'NSW' },
      { file: 'book/decks/georgia-oct29.html', variant: 'slides', title: 'Georgia' },
    ]
    await instrumentStaticHalfHtml({ staticDir, selectedPages: pages, pages })
    const page = new JSDOM(readFileSync(join(staticDir, 'book/decks/nsw-precision-nov05.html'), 'utf8')).window.document
    for (const [id, written] of LINKS) {
      const href = page.getElementById(id).getAttribute('href')
      const target = posix.join('book/decks', href.split(/[?#]/, 1)[0])
      assert.ok(existsSync(join(staticDir, target)), `static ${id}: ${href} resolves to missing ${target}`)
      assert.equal(href.slice(href.split(/[?#]/, 1)[0].length), written.slice(written.split(/[?#]/, 1)[0].length), `static ${id} keeps its fragment`)
    }
  } finally { rmSync(staticDir, { recursive: true, force: true }) }
})

test('a link that already reaches a static file, or a pinned history route, is left as written', async () => {
  const staticDir = mkdtempSync(join(tmpdir(), 'tlda-static-links-'))
  try {
    const write = (file, text) => { mkdirSync(dirname(join(staticDir, file)), { recursive: true }); writeFileSync(join(staticDir, file), text) }
    const links = '<a id="existing" href="../docs/kept/app/decks/kept.html">kept</a>'
      + '<a id="history" href="/docs/p/history/shadow-abc1234/quarto/decks/d.html#L4">pinned</a>'
    write('index.html', '<!doctype html><html><body></body></html>')
    write('book/docs/kept/app/decks/kept.html', '<!doctype html>')
    write('book/decks/a.html', deck(links))
    const pages = [{ file: 'book/decks/a.html', variant: 'slides', title: 'A' }]
    await instrumentStaticHalfHtml({ staticDir, selectedPages: pages, pages })
    const page = new JSDOM(readFileSync(join(staticDir, 'book/decks/a.html'), 'utf8')).window.document
    assert.equal(page.getElementById('existing').getAttribute('href'), '../docs/kept/app/decks/kept.html')
    assert.equal(page.getElementById('history').getAttribute('href'), '/docs/p/history/shadow-abc1234/quarto/decks/d.html#L4')
  } finally { rmSync(staticDir, { recursive: true, force: true }) }
})
