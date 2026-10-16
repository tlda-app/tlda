import test from 'node:test'
import assert from 'node:assert/strict'

const requests: { input: RequestInfo | URL; init?: RequestInit }[] = []
const storage = new Map([['tlda_token', 'operator-example'], ['tlda-classroom-token:course', 'student-example']])
const config = { name: 'publication', pages: 'files', basePath: '/course/', publicationUrl: 'https://reader.example.test/course/',
  database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
  store: { http: 'https://store.example.test:8443', ws: 'wss://store.example.test:8443' }, licenseKey: '' }
Object.assign(globalThis, { window: { location: new URL('https://reader.example.test/course/app.html?course=course'), __TLDA_CONFIG__: config,
  localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) },
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => { requests.push({ input, init }); return new Response('{}') } } })
Object.assign(globalThis, { localStorage: window.localStorage })
const { isPrivateTransportUrl, privateCredentials } = await import('../src/classroom/privateTransport.ts')
const { initToken, appendToken } = await import('../src/authToken.ts')

test('only exact configured HTTP/WS origins receive private transport', () => {
  for (const url of ['https://api.example.test/api/classroom/me', 'https://store.example.test:8443/docs/work/a.html', 'wss://store.example.test:8443/sync/doc-work']) {
    assert.equal(isPrivateTransportUrl(url), true, url)
    assert.equal(privateCredentials(url), 'include')
  }
  for (const url of ['/assets/app.js', './static/book/page.html', 'https://reader.example.test/course/page.html',
    'https://api.example.test.attacker.test/private', 'https://store.example.test:8443.attacker.test/private',
    'https://store.example.test:8444/private', 'https://api.example.test@attacker.test/private', 'https://user@api.example.test/private']) {
    assert.equal(isPrivateTransportUrl(url), false, url)
    assert.equal(privateCredentials(url), 'same-origin')
    assert.equal(appendToken(url), url)
  }
})

test('automatic fetch authentication preserves Request headers and explicit options; GH remains untouched', async () => {
  initToken()
  const options: RequestInit = { headers: { 'x-caller': 'kept' }, credentials: 'omit' }
  await window.fetch('/assets/app.js', options)
  assert.equal(requests.at(-1)?.init, options)
  const request = new Request('https://api.example.test/private', { method: 'POST', headers: { 'x-caller': 'kept' }, body: 'caller-body', credentials: 'omit' })
  await window.fetch(request)
  const result = requests.at(-1)!
  assert.equal(result.input, request)
  assert.equal(result.init?.credentials, 'omit')
  assert.equal(new Headers(result.init?.headers).get('x-caller'), 'kept')
  assert.equal(new Headers(result.init?.headers).get('x-tlda-student-token'), 'student-example')
  assert.equal(new Headers(result.init?.headers).get('authorization'), 'Bearer operator-example')
  await window.fetch('https://store.example.test:8443/private')
  assert.equal(requests.at(-1)?.init?.credentials, 'include')
  assert.match(appendToken('wss://store.example.test:8443/sync/room#fragment'), /\?token=operator-example&classroomToken=student-example#fragment$/)
})
