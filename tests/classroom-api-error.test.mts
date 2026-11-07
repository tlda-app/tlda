import assert from 'node:assert/strict'

Object.assign(globalThis, {
  window: {
    location: { search: '?course=missing' },
    localStorage: { getItem: () => null },
    // The client refuses to load without the injected config, so the test supplies one.
    __TLDA_CONFIG__: {
      name: 'test', pages: 'files', basePath: '/',
      database: { http: 'https://db.example.test', ws: 'wss://db.example.test' },
      store: { http: 'https://store.example.test', ws: 'wss://store.example.test' },
    },
  },
  fetch: async () => new Response(JSON.stringify({ error: 'Course not found' }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  }),
})

const { classroomApi } = await import('../src/classroom/api')
await assert.rejects(classroomApi.me(), { message: 'Course not found', status: 404 })

// A reader with no classroom sign-in gets 401, and the status is what lets the
// identity notice treat that as a public reader rather than a failure.
globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Unauthorized' }), {
  status: 401,
  headers: { 'content-type': 'application/json' },
})
await assert.rejects(classroomApi.me(), { message: 'Unauthorized', status: 401 })
