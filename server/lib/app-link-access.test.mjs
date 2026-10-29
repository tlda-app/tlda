import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { installAppLinkAccess, markAppReaderShell } from './app-link-access.mjs'
import { renderPublishedShell } from './publish-copy.mjs'

const shell = '<html><head><script type="module" src="./assets/app.js"></script></head><body></body></html>'
const file = 'static/book/chapter.html'

async function check({ mode = 'files', shellStatus = 200, html = markAppReaderShell(shell, mode), pages = [{ file }], metadataStatus = 200, failure = false, embedded = false, redirected = false, timeout = false } = {}) {
  const dom = new JSDOM(`<a href="../../app.html?location=${encodeURIComponent(file)}&course=course">App</a>`, {
    url: `https://pages.example.test/class/${file}${embedded ? '?_tldaShape=one' : ''}`, runScripts: 'outside-only',
  })
  const calls = []
  if (timeout) {
    const schedule = dom.window.setTimeout.bind(dom.window)
    dom.window.setTimeout = callback => schedule(callback, 0)
  }
  dom.window.fetch = async (url, options) => {
    calls.push({ url, options })
    if (failure) throw new Error('Network unavailable')
    if (timeout) return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }))
    const response = String(url).endsWith('/page-info.json')
      ? new Response(JSON.stringify(pages), { status: metadataStatus })
      : new Response(html, { status: shellStatus })
    if (redirected) Object.defineProperty(response, 'redirected', { value: true })
    return response
  }
  try {
    await dom.window.eval(`(${installAppLinkAccess.toString()})(document.querySelector('a'),${JSON.stringify(mode)})`)
    return { hidden: dom.window.document.querySelector('a').hidden, calls }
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

test('admission failures, ordinary200/login shells and wrong/missing page metadata keep it hidden', async () => {
  for (const options of [
    { shellStatus: 401 }, { shellStatus: 403 }, { shellStatus: 404 },
    { html: '<html><body>Login</body></html>' },
    { html: markAppReaderShell('<head></head><body>Missing client</body>', 'files') },
    { html: markAppReaderShell(shell, 'store') },
    { pages: [{ file: 'another.html' }] }, { pages: {} }, { metadataStatus: 403 },
    { failure: true }, { redirected: true }, { timeout: true },
  ]) assert.equal((await check(options)).hidden, true, JSON.stringify(options))
})

test('a marked store shell uses its real admission without borrowing file-reader access', async () => {
  assert.equal((await check({ mode: 'store' })).hidden, false)
  assert.equal((await check({ mode: 'store', shellStatus: 401 })).hidden, true)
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
