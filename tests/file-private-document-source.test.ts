import assert from 'node:assert/strict'
import test from 'node:test'

test('public files never fall back to the backend; only the explicit private project uses its existing gate', async () => {
  const requests: string[] = []
  const location = new URL('https://pages.example.test/site/app.html?location=static%2Findex.html&course=course')
  let refused = false
  const send = async (input: string) => {
    requests.push(input)
    const url = new URL(input, location)
    if (url.pathname === '/site/manifest.json') return Response.json({ documents: { book: { name: 'book', pages: 1 } } })
    assert.equal(url.origin, 'https://api.example.test')
    return refused ? Response.json({ error: 'Private document refused' }, { status: 403 }) : Response.json({ name: 'owned', pages: 1 })
  }
  Object.assign(globalThis, { window: {
    location, localStorage: { getItem: () => null }, fetch: send,
    __TLDA_CONFIG__: { name: 'test', pages: 'files', basePath: '/site/', publicationUrl: 'https://pages.example.test/site/',
      database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
      store: { http: 'https://api.example.test', ws: 'wss://api.example.test' }, licenseKey: '' },
  }, fetch: send })
  const { documentBase, fetchDocConfig } = await import('../src/pageSource')
  assert.equal(documentBase('book'), '/site/')
  assert.equal(await fetchDocConfig('missing-public'), null)
  assert.deepEqual(requests, ['/site/manifest.json'])
  requests.length = 0
  location.search = '?privateProject=owned&location=feedback.html&course=course'
  assert.equal(documentBase('book'), '/site/', 'unrelated public documents still use the shared static tree')
  const own = await fetchDocConfig('owned')
  assert.equal(own?.basePath, 'https://api.example.test/docs/owned/')
  assert.equal(new URL(requests[0]).pathname, '/api/projects/owned')
  refused = true
  await assert.rejects(fetchDocConfig('owned'), /Private document refused/)
  assert.equal(requests.length, 2, 'a backend refusal does not fall back to public files')
})
