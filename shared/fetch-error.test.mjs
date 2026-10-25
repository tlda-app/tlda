import test from 'node:test'
import assert from 'node:assert/strict'
import { describeFetchError } from './fetch-error.mjs'

test('a bare "fetch failed" carries its cause and the origin it was reaching', () => {
  const error = new TypeError('fetch failed', { cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) })
  assert.equal(
    describeFetchError(error, 'https://localhost:5176/api/capture-pane'),
    'fetch failed (DEPTH_ZERO_SELF_SIGNED_CERT self-signed certificate) while reaching https://localhost:5176',
  )
})

test('a real connection refusal names the code', () => {
  const error = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5176'), { code: 'ECONNREFUSED' }) })
  assert.match(describeFetchError(error, 'http://127.0.0.1:5176/x'), /ECONNREFUSED/)
})

test('a timeout says so', () => {
  const error = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  assert.match(describeFetchError(error, 'https://x.example/y'), /timed out.*while reaching https:\/\/x\.example/)
})

test('no cause and no url is just the message', () => {
  assert.equal(describeFetchError(new Error('boom')), 'boom')
})
