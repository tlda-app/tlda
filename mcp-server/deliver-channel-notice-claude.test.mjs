import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const configDir = mkdtempSync(join(tmpdir(), 'claude-channel-notice-'))
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = 'channel-test'
process.env.FLEET_HARNESS = 'claude'
delete process.env.FLEET_ID
delete process.env.FLEET_TMUX_SESSION
writeFileSync(join(configDir, 'daemon.yaml'), [
  'environments:',
  '  default: channel-test',
  '  values:',
  '    channel-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { initFleet, deliverChannelNotice } = await import('./fleet-tools.mjs')

test('Claude channel metadata uses strings while preserving broker notice values', async t => {
  t.after(() => rmSync(configDir, { recursive: true, force: true }))
  const notices = []
  initFleet({ notification: async notification => {
    assert.equal(notification.method, 'notifications/claude/channel')
    // Claude rejects the entire notification if any meta value is not a string.
    assert.ok(Object.values(notification.params.meta).every(value => typeof value === 'string'))
    notices.push(notification.params)
  } })
  const meta = {
    event_type: 'notification',
    priority: 'urgent',
    eventIds: [41, 42],
    unread: 2,
    publishedAtMs: 1794740724568,
    fromBroker: true,
    optional: undefined,
    absent: null,
  }
  const before = structuredClone(meta)
  assert.equal(await deliverChannelNotice('📬 Check your inbox().', meta), true)
  assert.deepEqual(notices, [{
    content: '📬 Check your inbox().',
    meta: {
      event_type: 'notification', priority: 'urgent', eventIds: '[41,42]',
      unread: '2', publishedAtMs: '1794740724568', fromBroker: 'true',
    },
  }])
  assert.deepEqual(meta, before, 'wire conversion must not change notice-gate input')
})
