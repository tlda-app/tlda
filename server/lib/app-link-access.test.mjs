import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { installAppLinkAccess, markAppReaderShell } from './app-link-access.mjs'
import { renderPublishedShell } from './publish-copy.mjs'
import { readClassroomTokenFrom } from '../../shared/classroom-token-read.mjs'

const shell = '<html><head><script type="module" src="./assets/app.js"></script></head><body></body></html>'
const file = 'static/book/chapter.html'
const page = { file, width: 1000, height: 1000 }
const documentManifest = { version: 1, kind: 'tlda-document', source: { format: 'qmd' }, document: { format: 'html' }, pages: [page], view: { kind: 'html-pages' } }
const marked = (html, mode, base = mode === 'files' ? '/class/' : 'https://pages.example.test', configs = [{ database: { http: 'https://pages.example.test' } }]) => markAppReaderShell(html, mode, base, configs)

async function check({ mode = 'files', shellStatus = 200, html = marked(shell, mode), pages = [page], metadataStatus = 200, failure = false, embedded = false, redirected = false, timeout = false,
  publication = { documents: { book: { name: 'book', pages: 1 } } }, publicationStatus = 200,
  manifest = documentManifest, manifestStatus = 200, config = { name: 'book', pages: 1 }, configStatus = 200, resourceStatus = 200,
  identity = { role: 'student', studentId: 'one', courseId: 'course' }, identityStatus = 200, identityFailure = false, storedToken = null } = {}) {
  const href = mode === 'files' ? `../../app.html?location=${encodeURIComponent(file)}&course=course` : `/docs/book/app/${file}`
  const dom = new JSDOM(`<a href="${href}">App</a>`, {
    url: `https://pages.example.test/class/${file}${embedded ? '?_tldaShape=one' : ''}`, runScripts: 'outside-only',
  })
  const calls = []
  if (storedToken) dom.window.localStorage.setItem('tlda-classroom-token:course', storedToken)
  if (timeout) {
    const schedule = dom.window.setTimeout.bind(dom.window)
    dom.window.setTimeout = callback => schedule(callback, 0)
  }
  dom.window.fetch = async (url, options) => {
    calls.push({ url, options })
    if (failure) throw new Error('Network unavailable')
    if (timeout) return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }))
    const path = new URL(url).pathname
    if (path.endsWith('/api/classroom/me') && identityFailure) throw new Error('Credentialed CORS refused')
    const payload = path.endsWith('/page-info.json') ? [pages, metadataStatus]
      : path.endsWith('/document-manifest.json') ? [manifest, manifestStatus]
      : path.endsWith('/manifest.json') ? [publication, publicationStatus]
      : path.startsWith('/api/projects/') ? [config, configStatus]
      : path.endsWith('/api/classroom/me') ? [identity, identityStatus] : null
    const isPage = new URL(url).searchParams.has('_tldaShape')
    const response = payload ? new Response(JSON.stringify(payload[0]), { status: payload[1] })
      : new Response(html, { status: isPage ? resourceStatus : shellStatus })
    if (redirected) Object.defineProperty(response, 'redirected', { value: true })
    return response
  }
  try {
    await dom.window.eval(`(${installAppLinkAccess.toString()})(document.querySelector('a'),${JSON.stringify(mode)},${readClassroomTokenFrom.toString()})`)
    return { hidden: dom.window.document.querySelector('a').hidden, href: dom.window.document.querySelector('a').href, calls }
  } finally { dom.window.close() }
}

test('an actual files reader and its matching page reveal the link without a presenter or token', async () => {
  const result = await check()
  assert.equal(result.hidden, false)
  assert.ok(result.calls.some(call => call.url.endsWith('/class/page-info.json')))
  for (const call of result.calls) {
    assert.equal(call.options.credentials, 'same-origin')
    assert.equal(call.options.headers, undefined)
    assert.equal(new URL(call.url).searchParams.has('token'), false)
  }
})

test('readable course files do not certify unavailable or refused reader identity', async () => {
  for (const options of [
    { identityStatus: 401 }, { identityStatus: 403 }, { identityFailure: true },
    { identity: {} }, { identity: { role: 'student', studentId: 'one', courseId: 'another-course' } },
    { identity: { role: 'instructor', courseId: 'course' } },
    { html: marked(shell, 'files', '/class/', []) },
  ]) assert.equal((await check(options)).hidden, true, JSON.stringify(options))
  assert.equal((await check({ identity: { role: 'instructor', instructorId: 'teacher', courseId: 'course' } })).hidden, false)
})

test('the identity check uses only the same selected backend and existing course credential as the reader', async () => {
  const result = await check({
    html: marked(shell, 'files', '/class/', [{ database: { http: 'https://backend.example.test' }, publicationUrl: 'https://pages.example.test/class/' }]),
    storedToken: 'example-student-credential',
  })
  assert.equal(result.hidden, false)
  const calls = result.calls.filter(call => call.options.headers)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://backend.example.test/api/classroom/me?course=course')
  assert.equal(calls[0].options.credentials, 'include')
  assert.equal(calls[0].options.headers['x-tlda-student-token'], 'example-student-credential')
  assert.equal(result.href.includes('example-student-credential'), false)
  assert.equal(readClassroomTokenFrom('?classroomToken=url-credential', 'course', () => 'stored'), 'url-credential')
  assert.equal(readClassroomTokenFrom('', 'course', () => { throw new Error('Storage blocked') }), null)
})

test('a portable reader checks only the backend selected for its actual destination', async () => {
  const configs = [
    { publicationUrl: 'https://pages.example.test/class/', database: { http: 'https://selected.example.test' } },
    { publicationUrl: 'https://other.example.test/', database: { http: 'https://other-backend.example.test' } },
  ]
  const result = await check({ html: marked(shell, 'files', '/class/', configs) })
  assert.equal(result.hidden, false)
  assert.ok(result.calls.some(call => call.url.startsWith('https://selected.example.test/api/classroom/me')))
  assert.equal(result.calls.some(call => call.url.includes('other-backend')), false)
})

test('admission failures, ordinary 200/login shells and wrong/missing page metadata keep it hidden', async () => {
  for (const options of [
    { shellStatus: 401 }, { shellStatus: 403 }, { shellStatus: 404 },
    { html: '<html><body>Login</body></html>' },
    { html: marked('<head></head><body>Missing client</body>', 'files') },
    { html: marked(shell, 'store') },
    { pages: [{ file: 'another.html' }] }, { pages: {} }, { metadataStatus: 403 },
    { failure: true }, { redirected: true }, { timeout: true },
  ]) assert.equal((await check(options)).hidden, true, JSON.stringify(options))
})

test('an admitted shell cannot certify a different declared reader base', async () => {
  for (const [mode, base] of [
    ['store', 'https://other.example.test'], ['files', 'https://other.example.test/'],
    ['files', '/other/'],
  ]) {
    const result = await check({ mode, html: marked(shell, mode, base) })
    assert.equal(result.hidden, true)
    assert.equal(result.calls.length, 1, 'mismatched configuration must stop before local metadata substitutes')
  }
})

test('an admitted shell cannot reveal a files reader with denied or missing required metadata', async () => {
  for (const options of [
    { publicationStatus: 403 }, { publicationStatus: 404 }, { publication: {} },
    { publication: { documents: {} } }, { publication: { documents: { book: { pages: 0 } } } },
    { manifestStatus: 403 }, { manifestStatus: 404 }, { manifest: {} },
    { manifest: { ...documentManifest, pages: [{ ...page, file: 'other.html' }] } },
    { resourceStatus: 403 }, { resourceStatus: 404 },
  ]) assert.equal((await check(options)).hidden, true, JSON.stringify(options))
})

// A live project has no document manifest: its pages are its page listing,
// which the project configuration carries, and the manifest is never asked for.
test('store mode requires its project configuration, page listing and requested page admission', async () => {
  const listed = { name: 'book', pages: 1, pageInfo: [page] }
  const admitted = await check({ mode: 'store', config: listed, manifestStatus: 404 })
  assert.equal(admitted.hidden, false)
  assert.ok(admitted.calls.some(call => String(call.url).includes('/api/projects/')), 'the project configuration is read')
  assert.equal(admitted.calls.some(call => String(call.url).endsWith('/document-manifest.json')), false)
  for (const options of [
    { shellStatus: 401 }, { configStatus: 403 }, { configStatus: 404 }, { config: { ...listed, pages: 0 } },
    { config: { name: 'book', pages: 1 } }, { config: { ...listed, pageInfo: {} } },
    { config: { ...listed, pageInfo: [{ ...page, file: 'other.html' }] } },
    { config: { ...listed, pageInfo: [{ file: page.file }] } },
    { resourceStatus: 403 }, { resourceStatus: 404 },
  ]) assert.equal((await check({ mode: 'store', config: listed, ...options })).hidden, true, JSON.stringify(options))
})

test('an embedded copy remains hidden and performs no request', async () => {
  const result = await check({ embedded: true })
  assert.equal(result.hidden, true)
  assert.deepEqual(result.calls, [])
})

test('published destination rendering puts exactly one files marker on the real existing shell', () => {
  const config = { pages: 'files', basePath: '/class/', database: { http: 'https://backend.test' } }
  const once = renderPublishedShell(shell, config)
  assert.match(once, /name="tlda-app-reader" content="files"/)
  const twice = renderPublishedShell(once, config)
  assert.equal((twice.match(/name="tlda-app-reader"/g) || []).length, 1)
})

test('the App link opens the app at the place the reader is on the page', async () => {
  const dom = new JSDOM(`<a href="../../app.html?location=${encodeURIComponent(file)}&course=course">App</a>`, {
    url: `https://pages.example.test/class/${file}#/sampling`, runScripts: 'outside-only',
  })
  dom.window.fetch = async () => new Response('{}', { status: 404 })
  try {
    await dom.window.eval(`(${installAppLinkAccess.toString()})(document.querySelector('a'),"files",${readClassroomTokenFrom.toString()})`)
    const anchor = dom.window.document.querySelector('a')
    // Reveal moves the page's address as slides change; the link takes it when used.
    dom.window.location.hash = '#/our-estimator'
    anchor.addEventListener('click', event => event.preventDefault())
    anchor.click()
    const opened = new URL(anchor.href)
    assert.equal(opened.hash, '#/our-estimator')
    assert.equal(opened.searchParams.get('location'), file)
    assert.equal(opened.searchParams.get('course'), 'course')
  } finally { dom.window.close() }
})
