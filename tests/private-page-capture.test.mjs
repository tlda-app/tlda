import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { readFileSync, readdirSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import * as parse5 from 'parse5'
import parseSrcset from 'parse-srcset'
import ts from 'typescript'
import { privatePageCaptureScript, privatePageRefusalScript } from '../server/lib/private-page-capture.mjs'
import { PRIVATE_PAGE_IDENTITY_HEADER, installPrivatePageCapture, sameCaptureIdentity, serializePrivatePage } from '../shared/private-page-capture.mjs'
import { snapshotResources } from '../shared/html-snapshot-resources.mjs'

const identity = { documentKey: 'submitted-control', file: 'homework.html', resolvedFile: 'homework.html', pageSha256: 'a'.repeat(64), build: null }
const requestId = '01234567-89ab-4cde-8fab-0123456789ab'
const tick = () => new Promise(resolve => setImmediate(resolve))

test('refused page answers only its configured parent and page with one error and no snapshot', () => {
  const host = new JSDOM('', { url: 'https://private.example/docs/submitted-control/homework.html', runScripts: 'outside-only' }).window
  const replies = [], parent = { postMessage: (data, origin) => replies.push({ data, origin }) }
  Object.defineProperty(host, 'parent', { value: parent })
  const error = 'HTTP 403 from the classroom document access check, observed 2026-01-01T00:00:00.000Z: Access refused'
  const script = privatePageRefusalScript({ parentOrigins: ['https://reader.example'], documentKey: identity.documentKey, file: identity.file, error })
  host.eval(script.slice('<script>'.length, -'</script>'.length))
  const send = (overrides = {}, origin = 'https://reader.example', source = parent) => host.dispatchEvent(new host.MessageEvent('message', {
    source, origin, data: { type: 'tlda-private-page-capture', version: 1, requestId, identity, ...overrides },
  }))
  try {
    send({}, 'https://attacker.example'); send({}, 'https://reader.example', {})
    send({ requestId: 'bad' }); send({ identity: { ...identity, documentKey: 'another-submission' } })
    send({ identity: { ...identity, file: 'another.html' } })
    assert.equal(replies.length, 0)
    send(); send()
    assert.equal(replies.length, 1)
    assert.equal(replies[0].origin, 'https://reader.example')
    assert.equal(replies[0].data.ok, false)
    assert.equal(replies[0].data.error, error)
    assert.equal(replies[0].data.snapshot, undefined)
    assert.equal(sameCaptureIdentity(replies[0].data.identity, identity), true)
  } finally { host.close() }
})

test('normal snapshots carry stylesheet font bytes and report missing resources', async () => {
  const host = new JSDOM('', { url: 'https://reader.example/' }).window
  const css = '@font-face{font-family:proof;src:URL("fonts/proof.woff2")} .plot{background:url(../plot.png)}'
  const calls = []
  // jsdom's Blob lacks text(); the stylesheet is the ordinary fetch Blob.
  const load = fail => snapshotResources(host, async url => {
    calls.push(url)
    if (url.endsWith('sheet.css')) return { text: async () => css }
    if (fail && url.endsWith('.woff2')) throw new Error('missing font control')
    return new host.Blob(['carried bytes'])
  })
  try {
    const linked = []
    const result = await load(false).carriedStyles({ stylesheets: ['https://reader.example/css/sheet.css'], inline: [] }, host.location.href, linked)
    assert.deepEqual(linked, [])
    assert.equal((result.inline[0].match(/data:application\/octet-stream;base64/g) || []).length, 2)
    assert.ok(calls.includes('https://reader.example/css/fonts/proof.woff2'))
    assert.ok(calls.includes('https://reader.example/plot.png'))
    const missing = []
    const refused = await load(true).carriedStyles({ stylesheets: ['https://reader.example/css/sheet.css'], inline: [] }, host.location.href, missing)
    assert.match(missing.join(' '), /missing font control/)
    assert.match(refused.inline[0], /https:\/\/reader.example\/css\/fonts\/proof.woff2/)
  } finally { host.close() }
})

test('private capture script is absent without policy and cannot embed a wildcard policy', () => {
  assert.equal(privatePageCaptureScript(null), '')
  assert.throws(() => privatePageCaptureScript({ parentOrigins: ['*'], identity }))
  const source = privatePageCaptureScript({ parentOrigins: ['https://reader.example'], identity })
  assert.match(source, /^<script>/)
  assert.match(source, /snapshotResources/)
  assert.doesNotThrow(() => new Function(source.slice('<script>'.length, -'</script>'.length)))
  assert.equal(sameCaptureIdentity(identity, { ...identity, build: { buildId: 'new' } }), false)
  assert.equal(sameCaptureIdentity(identity, { ...identity }), true)
})

test('snapshot resource credentials use the shared exact-origin transport predicate', async () => {
  const host = new JSDOM('', { url: 'https://qtm285.github.io/static/' }).window
  const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const transport = {}
  runInNewContext(compile('../src/classroom/privateTransport.ts'), { exports: transport, window: host, URL,
    require: () => ({ ACTIVE_CONFIG: { publicationUrl: 'https://qtm285.github.io/static/', database: { http: 'https://database.example', ws: 'wss://database.example' }, store: { http: 'https://private.example', ws: 'wss://private.example' } } }) })
  for (const url of ['https://private.example/resource.css', 'https://database.example/api', 'wss://private.example/room']) assert.equal(transport.isPrivateTransportUrl(url), true)
  for (const url of ['https://qtm285.github.io/static/figure.svg', '/static/figure.svg', 'https://private.example.attacker.example/file', 'https://private.example@attacker.example/file', 'https://private.example:444/file']) assert.equal(transport.isPrivateTransportUrl(url), false)
  const calls = [], appended = [], snapshot = {}
  let load
  runInNewContext(compile('../src/sticky/htmlSnapshot.ts'), { exports: snapshot, window: host, URL,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, blob: async () => new Blob(['carried']) } },
    require: name => name.endsWith('authToken') ? { appendToken: url => { appended.push(url); return url + '?token=control' } }
      : name.endsWith('privateTransport') ? transport
        : name.includes('html-snapshot-resources') ? { snapshotResources: (_, loader) => { load = loader; return { absoluteCssUrls: () => '' } } } : {},
  })
  try {
    snapshot.absoluteCssUrls('', '')
    await load('https://qtm285.github.io/static/figure.svg')
    await load('https://private.example/figure.svg')
    await load('https://private.example.attacker.example/figure.svg')
    assert.deepEqual(appended, ['https://private.example/figure.svg'])
    assert.deepEqual(calls.map(call => call.init.credentials), ['omit', 'include', 'omit'])
    assert.equal(calls[0].url, 'https://qtm285.github.io/static/figure.svg')
  } finally { host.close() }
})

test('capture acquires entitled bytes before layout and refuses missing or changed server identity', async () => {
  const host = new JSDOM('', { url: 'https://reader.example/' }).window
  const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const environment = { window: host, document: host.document, DOMParser: host.DOMParser, URL, atob, AbortController, TextEncoder, performance, setTimeout, clearTimeout }
  const assets = {}
  runInNewContext(compile('../src/sticky/pdfAssets.ts'), { ...environment, exports: assets, require: name => name.endsWith('activeConfig') ? { STORE_HTTP: 'https://private.example' } : name.includes('html-snapshot-resources') ? { snapshotResources } : { readClassroomToken: () => null } })
  const calls = [], layouts = []
  const resourceResponses = new Map()
  // The app's own KaTeX files, as the Vite-only module would hand them over.
  const katexDist = new URL('../node_modules/katex/dist/', import.meta.url)
  const bundledKatex = { css: readFileSync(new URL('katex.min.css', katexDist), 'utf8'), fonts: Object.fromEntries(
    readdirSync(new URL('fonts/', katexDist)).filter(f => f.endsWith('.woff2')).map(f => [f, `data:font/woff2;base64,${readFileSync(new URL(`fonts/${f}`, katexDist)).toString('base64')}`])) }
  const katexStyles = {}
  runInNewContext(compile('../src/classroom/captureKatexStyles.ts'), { exports: katexStyles, require: () => ({ bundledKatex }) })
  let actual = identity, status = 200, body = '<p>Submitted work</p>', token = null
  const dataUri = async blob => `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`
  const resources = (_, load) => ({ ...snapshotResources(host, load), dataUri,
    // Focused acquisition diagnostic. Native layout/math/PDF are acceptance
    // obligations on the actual app, not claims made by this spy.
    withDocument: async (_doc, html) => { layouts.push(html); return { html } },
  })
  const exported = {}
  runInNewContext(compile('../src/classroom/privatePageCapture.ts'), { ...environment, exports: exported,
    fetch: async (url, init) => {
      calls.push({ url, init }); init.signal.throwIfAborted()
      if (resourceResponses.has(url)) {
        const { body, type, status = 200 } = resourceResponses.get(url)
        const blob = Object.assign(new host.Blob([body], { type }), { text: async () => body })
        return { ok: status === 200, status, blob: async () => blob }
      }
      if (!url.endsWith('.html')) return new Response(new Blob(['figure'], { type: 'image/png' }))
      return new Response(status === 200 ? body : JSON.stringify({ error: 'Access refused' }), { status,
        headers: actual ? { [PRIVATE_PAGE_IDENTITY_HEADER]: JSON.stringify(actual) } : {} })
    },
    require: name => name === 'parse5' ? parse5 : name === 'parse-srcset' ? { default: parseSrcset }
      : name.endsWith('captureKatexStyles') ? katexStyles
      : name.includes('shared/private-page-capture') ? { PRIVATE_PAGE_IDENTITY_HEADER, sameCaptureIdentity }
        : name.includes('html-snapshot-resources') ? { snapshotResources: resources }
          : name.endsWith('pdfAssets') ? assets : name.endsWith('privateTransport') ? {
            isPrivateTransportUrl: url => new URL(url).origin === 'https://private.example', privateCredentials: () => 'include',
          } : { readClassroomToken: () => null, getToken: () => token },
  })
  const capture = signal => exported.capturePrivatePage('https://private.example/docs/submitted-control/homework.html', identity, 800, signal || new AbortController().signal)
  try {
    actual = null
    await assert.rejects(capture(), /no server-produced capture identity/)
    actual = { ...identity, pageSha256: 'b'.repeat(64) }
    await assert.rejects(capture(), /changed after the export/)
    assert.equal(layouts.length, 0)
    status = 403
    await assert.rejects(capture(), /HTTP 403, observed .*Access refused.*No complete PDF was produced/)
    const cancelled = new AbortController(); cancelled.abort()
    await assert.rejects(capture(cancelled.signal), /abort/i)
    status = 200; actual = identity
    body = '<base href="./figures/"><script>throw 1</script><img src="plot.png" srcset="plot.png 1x, plot.png 2x" onload="throw 1"><p>Submitted work</p>'
    await capture()
    assert.equal(layouts.length, 1)
    assert.match(layouts[0], /Submitted work/)
    assert.match(layouts[0], /Content-Security-Policy/)
    assert.match(layouts[0], /data:image\/png;base64/)
    assert.doesNotMatch(layouts[0], /<script|<base|onload|https:\/\/private/)
    assert.ok(calls.some(call => call.url === 'https://private.example/docs/submitted-control/figures/plot.png'))
    assert.equal(calls[0].init.credentials, 'include')
    assert.equal(calls[0].init.headers, undefined, 'no explicit export principal or credential')
    // Work submitted before the course carried its own KaTeX links Quarto's
    // default CDN stylesheet. Exactly that URL is answered from the app's copy.
    const quartoKatex = 'https://cdn.jsdelivr.net/npm/katex@latest/dist/katex.min.css'
    const before = calls.length
    body = `<link rel="stylesheet" href="${quartoKatex}"><p>Submitted work <span class="math inline">\\(x\\)</span></p>`
    await capture()
    assert.equal(calls.slice(before).some(call => call.url.startsWith('https://cdn.jsdelivr.net')), false, 'the CDN is never requested')
    assert.match(layouts.at(-1), /font-family:KaTeX_AMS/)
    assert.match(layouts.at(-1), /data:font\/woff2;base64/)
    assert.doesNotMatch(layouts.at(-1), /cdn\.jsdelivr|url\((?!data:)|\.woff[^2]|\.ttf/)
    layouts.pop()
    for (const other of ['https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css', `${quartoKatex}?x=1`, 'https://cdn.jsdelivr.net/npm/other@latest/dist/other.css']) {
      body = `<link rel="stylesheet" href="${other}">`
      await assert.rejects(capture(), /outside the admitted page output/, other)
    }
    body = '<img src="https://attacker.example/plot.png">'
    await assert.rejects(capture(), /outside the admitted page output/)
    body = '<canvas></canvas>'
    await assert.rejects(capture(), /unsupported embedded content/)
    assert.equal(layouts.length, 1)
    body = '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><defs><path id="glyph"/></defs><image xlink:href="plot.png"/><use xlink:href="#glyph"/></svg>'
    await capture()
    assert.match(layouts[1], /<image href="data:image\/png;base64/)
    assert.match(layouts[1], /<use xlink:href="#glyph"/)
    body = '<svg><use xlink:href="sprite.svg#glyph"/></svg>'
    await assert.rejects(capture(), /uncarried external figure/)
    token = 'credential-control'; body = '<p>credential-control</p>'
    await assert.rejects(capture(), /input still contains a transport credential/)
    assert.equal(layouts.length, 2, 'credentials and unsupported resources never reach layout')
    token = null
    // The actual accepted theme imports this public Roboto stylesheet. These
    // controlled bytes exercise acquisition only; native PDF proof is separate.
    const fontCss = 'https://fonts.googleapis.com/css?family=Roboto:200,200i,300,300i,350,350i,400,400i,700,700i'
    const fontUrl = 'https://fonts.gstatic.com/s/roboto/v51/control.woff2'
    const css = `@font-face{font-family:Roboto;font-weight:700;font-style:italic;src:url(${fontUrl});unicode-range:U+0000-00FF}`
    resourceResponses.set(fontCss, { body: css, type: 'text/css;charset=utf-8' })
    resourceResponses.set(fontUrl, { body: 'font-control', type: 'font/woff2' })
    body = `<style>@import"${fontCss}";</style><p>Submitted work</p>`
    await capture()
    assert.match(layouts[2], /font-family:Roboto;font-weight:700;font-style:italic/)
    assert.match(layouts[2], /unicode-range:U\+0000-00FF/)
    assert.match(layouts[2], /data:font\/woff2;base64/)
    assert.doesNotMatch(layouts[2], /fonts\.googleapis\.com|fonts\.gstatic\.com/)
    for (const url of [fontCss, fontUrl]) {
      const { init } = calls.find(call => call.url === url)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.referrerPolicy, 'no-referrer')
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers, undefined)
    }
    resourceResponses.set(fontUrl, { body: '<p>wrong type</p>', type: 'text/html' })
    await assert.rejects(capture(), /unexpected MIME type text\/html/)
    resourceResponses.set(fontUrl, { body: '', type: 'font/woff2', status: 403 })
    await assert.rejects(capture(), /returned HTTP 403/)
    resourceResponses.set(fontCss, { body: css, type: 'text/html' })
    await assert.rejects(capture(), /unexpected MIME type text\/html/)
    resourceResponses.set(fontCss, { body: '', type: 'text/css' })
    await assert.rejects(capture(), /contains no font files/)
    resourceResponses.set(fontCss, { body: css.replace(fontUrl, 'https://attacker.example/font.woff2'), type: 'text/css' })
    await assert.rejects(capture(), /unsupported font resource/)
    assert.equal(calls.some(call => call.url === 'https://attacker.example/font.woff2'), false)
    body = `<img src="${fontUrl}">`
    await assert.rejects(capture(), /outside the admitted page output/, 'an unreferenced public font is not admitted')
    body = `<style>@import"${fontCss}&text=credential-control";</style>`
    await assert.rejects(capture(), /outside the admitted page output/)
    assert.equal(calls.some(call => call.url.includes('&text=')), false)
    token = 'credential-control'
    const secretUrl = fontUrl.replace('control.woff2', token + '.woff2')
    resourceResponses.set(fontCss, { body: css.replace(fontUrl, secretUrl), type: 'text/css' })
    body = `<style>@import"${fontCss}";</style>`
    await assert.rejects(capture(), /public font URL contains a transport credential/)
    assert.equal(calls.some(call => call.url === secretUrl), false)
    assert.equal(layouts.length, 3, 'public font failures never reach layout')
  } finally { host.close() }
})

test('child binds origin, direct parent, one request and pinned byte/native provenance', async () => {
  const dom = new JSDOM('', { url: 'https://private.example/docs/submitted-control/homework.html', runScripts: 'outside-only' })
  const host = dom.window, replies = []
  const parent = { postMessage: (data, origin) => replies.push({ data, origin }) }
  Object.defineProperty(host, 'parent', { value: parent })
  let captures = 0
  const install = host.eval(`(${installPrivatePageCapture.toString()})`)
  install({ parentOrigins: ['https://reader.example'], identity }, async () => { captures++; return { html: 'inert-control' } }, null, sameCaptureIdentity)
  const send = (overrides = {}, origin = 'https://reader.example', source = parent) => host.dispatchEvent(new host.MessageEvent('message', {
    origin, source, data: { type: 'tlda-private-page-capture', version: 1, requestId, identity, ...overrides },
  }))
  try {
    send({}, 'https://wrong.example'); send({}, 'https://reader.example', {}); send({ requestId: 'bad' }); await tick()
    assert.equal(captures, 0); assert.equal(replies.length, 0)
    send(); await tick(); send(); await tick()
    assert.equal(captures, 1); assert.equal(replies.length, 1)
    assert.equal(replies[0].origin, 'https://reader.example'); assert.equal(replies[0].data.ok, true)
  } finally { host.close() }

  for (const changed of [{ pageSha256: 'b'.repeat(64) }, { file: 'sibling.html' }, { build: { buildId: 'moved' } }]) {
    const window = new JSDOM('', { url: 'https://private.example/', runScripts: 'outside-only' }).window
    const messages = [], parent = { postMessage: data => messages.push(data) }
    Object.defineProperty(window, 'parent', { value: parent })
    window.eval(`(${installPrivatePageCapture.toString()})`)({ parentOrigins: ['https://reader.example'], identity }, () => { throw new Error('Must not capture a mismatched page') }, null, sameCaptureIdentity)
    window.dispatchEvent(new window.MessageEvent('message', { source: parent, origin: 'https://reader.example', data: { type: 'tlda-private-page-capture', version: 1, requestId, identity: { ...identity, ...changed } } }))
    await tick(); assert.equal(messages.length, 1); assert.equal(messages[0].ok, false); assert.equal(messages[0].snapshot, undefined); window.close()
  }
})

test('pruned image nodes cannot change a retained plot source', async () => {
  // Focused clone/source diagnostic. Resource conversion and layout are spies,
  // so this does not claim rendered-page or PDF acceptance.
  const window = new JSDOM('<button><img src="button.png"></button><img id="plot" src="plot.png"><p id="ans-exr" onclick="alert(1)">Unchanged submitted answer</p><form><textarea>Written answer</textarea><input type="password" value="credential-control"></form><script>credential-control</script><a href="/docs/control?classroomToken=credential-control">A link</a>', { url: 'https://private.example/docs/control/homework.html?classroomToken=credential-control' }).window
  await tick()
  for (const image of window.document.images) {
    Object.defineProperty(image, 'complete', { value: true })
    Object.defineProperty(image, 'naturalWidth', { value: 20 })
  }
  const observed = []
  const factory = () => ({
    inlineImage: async image => { observed.push(image.src); image.setAttribute('src', 'data:image/png;base64,AA==') },
    measuredHeight: async () => 100,
  })
  try {
    const captured = await serializePrivatePage(window.document, new window.AbortController().signal, factory)
    assert.deepEqual(observed, ['https://private.example/docs/control/plot.png'])
    assert.match(captured.html, /Unchanged submitted answer/)
    assert.match(captured.html, /Written answer/)
    assert.doesNotMatch(captured.html, /credential-control|onclick|<script|<form|<textarea|<input/)
    assert.deepEqual(captured.answerIds, ['ans-exr'])
    assert.equal(window.document.querySelectorAll('button img').length, 1)
  } finally { window.close() }
})

test('capture retains inert mathematical layout and prepares the complete unmarked print before measuring', async () => {
  const window = new JSDOM('<html class="tlda-dark" style="background:transparent"><body style="background:transparent"><p id="ans-exr" jax="CHTML">Exact answer</p><mjx-container jax="CHTML" display="true" onclick="credential-control" data-transport="credential-control" unknown-transport="opaque-control"><mjx-mfrac bevelled="true"><mjx-c size="s" space="2">x</mjx-c></mjx-mfrac></mjx-container><math xmlns="http://www.w3.org/1998/Math/MathML" display="block" definitionURL="https://private.example/opaque-control"><mi mathvariant="bold" href="https://private.example/credential-control">x</mi><mo stretchy="false" separator="true">,</mo></math><pre>unaltered long code line</pre></body></html>', { url: 'https://private.example/docs/control/homework.html?classroomToken=credential-control' }).window
  await tick()
  let measured
  const factory = () => ({
    measuredHeight: async (_doc, html) => { measured = html; return 200 },
  })
  try {
    const captured = await serializePrivatePage(window.document, new window.AbortController().signal, factory)
    assert.equal(captured.html, measured)
    const parsed = new window.DOMParser().parseFromString(captured.html, 'text/html')
    assert.equal(parsed.querySelector('mjx-container').getAttribute('jax'), 'CHTML')
    assert.equal(parsed.querySelector('mjx-container').getAttribute('display'), 'true')
    assert.equal(parsed.querySelector('mjx-mfrac').getAttribute('bevelled'), 'true')
    assert.equal(parsed.querySelector('mjx-c').getAttribute('size'), 's')
    assert.equal(parsed.querySelector('mjx-c').getAttribute('space'), '2')
    assert.equal(parsed.querySelector('mi').getAttribute('mathvariant'), 'bold')
    assert.equal(parsed.querySelector('mo').getAttribute('stretchy'), 'false')
    assert.equal(parsed.querySelector('mo').getAttribute('separator'), 'true')
    assert.equal(parsed.querySelector('mi').hasAttribute('href'), false)
    assert.equal(parsed.querySelector('p').hasAttribute('jax'), false)
    assert.doesNotMatch(captured.html, /credential-control|opaque-control|onclick|data-transport|unknown-transport|definitionurl/i)
    assert.equal(parsed.documentElement.className, 'tlda-dark')
    assert.equal(parsed.documentElement.style.background, 'rgb(255, 255, 255)')
    assert.equal(parsed.documentElement.style.getPropertyPriority('background'), 'important')
    assert.equal(parsed.querySelector('pre').textContent, 'unaltered long code line')
    assert.equal(window.document.documentElement.style.background, 'transparent')
    assert.equal(window.document.querySelector('mjx-container').getAttribute('data-transport'), 'credential-control')
  } finally { window.close() }
})

test('a capture cancelled while the page math is unrendered names that wait and where the math script comes from', async () => {
  // The script element is inert here (jsdom runs no scripts): this is the page
  // a browser shows when its MathJax host is unreachable.
  const window = new JSDOM('<html><head><script src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-chtml-full.js"></script></head><body><p>Let <span class="math inline">\\(x^2\\)</span> and <span class="math display">\\[y\\]</span>.</p></body></html>', { url: 'https://private.example/docs/control/homework.html' }).window
  await tick()
  const controller = new window.AbortController()
  setTimeout(() => controller.abort(), 120)
  try {
    await assert.rejects(serializePrivatePage(window.document, controller.signal, () => ({})),
      { message: 'Submitted page capture was cancelled while waiting for 2 mathematics element(s) to render (math script from https://cdn.jsdelivr.net).' })
  } finally { window.close() }
})

test('a stylesheet whose font import cannot be reached is refused naming the import host, not its address', async () => {
  const window = new JSDOM('<html><head><link rel="stylesheet" href="theme.css"></head><body><p>Answer</p></body></html>', { url: 'https://private.example/docs/control/homework.html?classroomToken=credential-control' }).window
  const requested = []
  window.fetch = async url => {
    requested.push(url)
    if (url === 'https://private.example/docs/control/theme.css') {
      return new Response('@import url("https://fonts.googleapis.com/css2?family=Proof&display=swap");\nbody{color:black}')
    }
    throw new TypeError('Failed to fetch')
  }
  await tick()
  try {
    await assert.rejects(serializePrivatePage(window.document, new window.AbortController().signal, snapshotResources),
      { message: 'A submitted page stylesheet (from https://private.example) could not be carried: it loads from https://fonts.googleapis.com (no response).' })
    // The refused import is attempted (as an import, then as its uncarried url()).
    assert.deepEqual([...new Set(requested)], ['https://private.example/docs/control/theme.css', 'https://fonts.googleapis.com/css2?family=Proof&display=swap'])
  } finally { window.close() }
})
