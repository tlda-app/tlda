import assert from 'node:assert/strict'
import test from 'node:test'

test('a files reader loads recordings from its configured store and distinguishes missing from refused', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalFetch = globalThis.fetch
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    location: { origin: 'https://published.invalid', href: 'https://published.invalid/site/app.html' },
    __TLDA_CONFIG__: {
      name: 'recording-api-test', pages: 'files', basePath: '/', licenseKey: '',
      publicationUrl: 'https://published.invalid/site/',
      database: { http: 'https://database.invalid', ws: 'wss://database.invalid' },
      store: { http: 'https://private-store.invalid', ws: 'wss://private-store.invalid' },
    },
  } })
  try {
    const { getRecording, recordingAudioUrl } = await import('../src/recording/recordingApi')
    const { privateCredentials, isPrivateTransportUrl } = await import('../src/classroom/privateTransport')
    const requests: string[] = []
    const credentials: Array<RequestCredentials | undefined> = []
    let response = new Response(JSON.stringify({ id: 'recording-one', events: [] }), { status: 200 })
    globalThis.fetch = async (input, init) => {
      requests.push(String(input))
      credentials.push(init?.credentials)
      return response
    }
    assert.equal((await getRecording('course', 'recording-one'))?.id, 'recording-one')
    assert.equal(requests.at(-1), 'https://private-store.invalid/api/projects/course/recording/recording-one')
    assert.equal(credentials.at(-1), 'include')
    assert.equal(privateCredentials('https://published.invalid/site/static/book/page.html'), 'same-origin')
    assert.equal(privateCredentials('https://unconfigured.invalid/private'), 'same-origin')
    assert.equal(isPrivateTransportUrl('https://private-store.invalid/api/private'), true)
    assert.equal(isPrivateTransportUrl('wss://private-store.invalid/sync'), true)
    assert.equal(isPrivateTransportUrl('https://private-store.invalid.evil.invalid/api/private'), false)
    assert.equal(privateCredentials('https://private-store.invalid.evil.invalid/api/private'), 'same-origin')
    assert.equal(isPrivateTransportUrl('https://private-store.invalid:8443/api/private'), false)
    const { ACTIVE_CONFIG } = await import('../src/activeConfig')
    const portable = ACTIVE_CONFIG.publicationUrl
    ACTIVE_CONFIG.publicationUrl = undefined
    assert.equal(privateCredentials('https://private-store.invalid/api/private'), 'same-origin')
    ACTIVE_CONFIG.publicationUrl = portable
    assert.equal(recordingAudioUrl('course', 'recording-one', true),
      'https://private-store.invalid/api/projects/course/recording-draft/recording-one/audio')

    response = new Response('{}', { status: 404 })
    assert.equal(await getRecording('course', 'missing'), null)

    response = new Response(JSON.stringify({ error: 'Instructor access required' }), { status: 403 })
    await assert.rejects(getRecording('course', 'private', true), /HTTP 403.*Instructor access required/)
    assert.equal(requests.at(-1), 'https://private-store.invalid/api/projects/course/recording-draft/private')

    response = new Response('Unavailable', { status: 503 })
    await assert.rejects(getRecording('course', 'unavailable'), /HTTP 503/)
  } finally {
    globalThis.fetch = originalFetch
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
