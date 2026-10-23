import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

test('explicit empty webhook target suppresses preview delivery; configured targets still send', async t => {
  const previous = process.env.FLEET_WEBHOOK_URL
  t.after(() => {
    if (previous === undefined) delete process.env.FLEET_WEBHOOK_URL
    else process.env.FLEET_WEBHOOK_URL = previous
    mock.restoreAll()
  })
  let calls = 0
  mock.method(globalThis, 'fetch', async url => {
    calls++
    assert.equal(url, 'http://127.0.0.1:5190/test-only')
    return { ok: true }
  })
  process.env.FLEET_WEBHOOK_URL = ''
  const disabled = await import('../../server/lib/webhooks.mjs?disabled-test')
  await disabled.emitBuildComplete('disposable', { status: 'success' })
  assert.equal(calls, 0)
  process.env.FLEET_WEBHOOK_URL = 'http://127.0.0.1:5190/test-only'
  const enabled = await import('../../server/lib/webhooks.mjs?enabled-test')
  await enabled.emitBuildComplete('disposable', { status: 'success' })
  assert.equal(calls, 1)
})
