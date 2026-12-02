// The Post routes: operator-only, the exact project passed through, a status
// read only from a daemon that holds this project's checkout.
import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { installCourseSitePostRoutes } from './course-site-post.mjs'

async function serve(t, { connected = ['mini:testing'] } = {}) {
  const calls = []
  const app = express()
  installCourseSitePostRoutes(app, {
    requireOperatorWrite: (req, res, next) => req.get('authorization') === 'Bearer operator' ? next() : res.status(401).json({ error: 'Unauthorized' }),
    projectName: name => name,
    bindingsFor: name => name === 'validity-dec01' ? [{ daemonKey: 'mini:testing', bindingId: 'b1' }] : [],
    isConnected: key => connected.includes(key),
    sendDaemon: async (daemon, operation, params) => {
      calls.push([daemon, operation, params])
      if (operation === 'course-site-post') return { job: 'job-1' }
      return { id: params.job, project: params.job === 'job-1' ? 'validity-dec01' : 'other', state: 'deploying' }
    },
  })
  const server = app.listen(0)
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}/api/projects`
  const call = (path, { method = 'GET', who = 'operator' } = {}) => fetch(base + path, { method,
    headers: { 'content-type': 'application/json', ...(who && { authorization: `Bearer ${who}` }) }, body: method === 'POST' ? '{}' : undefined })
  return { call, calls }
}

test('a student or reader is refused and no daemon is asked', async t => {
  const { call, calls } = await serve(t)
  for (const who of ['student', null]) {
    assert.equal((await call('/validity-dec01/course-site-post', { who })).status, 401)
    assert.equal((await call('/validity-dec01/course-site-post', { method: 'POST', who })).status, 401)
    assert.equal((await call('/validity-dec01/course-site-post/job-1?daemon=mini:testing', { who })).status, 401)
  }
  assert.deepEqual(calls, [])
})

test('an operator starts a post of exactly the project in the address, and reads its state', async t => {
  const { call, calls } = await serve(t)
  assert.deepEqual(await (await call('/validity-dec01/course-site-post')).json(), { available: true, daemon: 'mini:testing' })
  const started = await (await call('/validity-dec01/course-site-post', { method: 'POST' })).json()
  assert.deepEqual(started, { job: 'job-1', daemon: 'mini:testing', alreadyRunning: false })
  assert.deepEqual(calls[0], ['mini:testing', 'course-site-post', { project: 'validity-dec01' }])
  const status = await (await call('/validity-dec01/course-site-post/job-1?daemon=mini:testing')).json()
  assert.equal(status.state, 'deploying')
})

test('a status read cannot be pointed at another daemon or another project\'s post', async t => {
  const { call, calls } = await serve(t)
  assert.equal((await call('/validity-dec01/course-site-post/job-1?daemon=air:testing')).status, 400)
  assert.equal(calls.length, 0)
  assert.equal((await call('/validity-dec01/course-site-post/job-2?daemon=mini:testing')).status, 400)
})

test('no checkout, or its daemon not connected: not available, and a post is refused', async t => {
  let { call } = await serve(t)
  assert.equal((await (await call('/other/course-site-post')).json()).available, false)
  ;({ call } = await serve(t, { connected: [] }))
  const answer = await (await call('/validity-dec01/course-site-post')).json()
  assert.deepEqual([answer.available, /not connected/.test(answer.reason)], [false, true])
  assert.equal((await call('/validity-dec01/course-site-post', { method: 'POST' })).status, 409)
})
