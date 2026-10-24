import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { markdownResponseTiming } from './markdown-response-timing.mjs'

test('response phases isolate pre-send navigation and survive in the retained-event fields', async () => {
  const app = express()
  let retained
  app.get('/document', (_req, res) => {
    let clock = 100
    res.locals.requestStartedAtMs = clock
    clock += 12 // access checks and work before the Markdown branch
    const timing = markdownResponseTiming(res, () => clock)
    for (const elapsed of [3, 17, 2, 5, 0, 9, 2100, 1]) {
      clock += elapsed
      timing.mark()
    }
    timing.finish()
    retained = res.locals.markdownPhasesMs
    res.send('private document body')
  })
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance))
  })
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/document`)
    assert.equal(await response.text(), 'private document body')
    assert.equal(retained.navigation, 2100)
    assert.equal(retained.columns, 17)
    assert.equal(retained.before_markdown, 12)
    assert.equal(Object.values(retained).reduce((sum, duration) => sum + duration, 0), 2149)
    const header = response.headers.get('server-timing')
    assert.match(header, /md_navigation;dur=2100/)
    assert.equal(header.split(', ').length, 9)
    assert.match(header, /^(md_[a-z_]+;dur=\d+(?:\.\d+)?)(, md_[a-z_]+;dur=\d+(?:\.\d+)?)*$/)
    assert.doesNotMatch(header, /private|document body/)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('diagnostic fields stay bounded and completed phases remain available on failure', () => {
  let clock = 0
  const res = { locals: { requestStartedAtMs: 0 }, set() {} }
  const timing = markdownResponseTiming(res, () => clock)
  clock = 25
  timing.mark()
  // A subsequent operation can throw: prior measurements already live on res,
  // so the existing http-error event can retain them without a separate log.
  assert.deepEqual(res.locals.markdownPhasesMs, { before_markdown: 0, project: 25 })
  for (let i = 0; i < 100; i++) { clock++; timing.mark() }
  assert.equal(Object.keys(res.locals.markdownPhasesMs).length, 9)
})
