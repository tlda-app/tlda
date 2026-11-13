import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import {
  SYNC_OFFLINE_BADGE_GRACE_MS,
  createSyncOfflineGraceController,
  isSyncRemotelyOffline,
  useSyncOfflineBadge,
} from './syncOfflineGrace.ts'

test('SYNC_OFFLINE_BADGE_GRACE_MS is 4000ms and isSyncRemotelyOffline matches only synced-remote + offline', () => {
  assert.equal(SYNC_OFFLINE_BADGE_GRACE_MS, 4000)
  assert.equal(isSyncRemotelyOffline({ status: 'synced-remote', connectionStatus: 'offline' }), true)
  assert.equal(isSyncRemotelyOffline({ status: 'synced-remote', connectionStatus: 'online' }), false)
  assert.equal(isSyncRemotelyOffline({ status: 'loading', connectionStatus: 'offline' }), false)
  assert.equal(isSyncRemotelyOffline({ status: 'error', connectionStatus: 'offline' }), false)
  assert.equal(isSyncRemotelyOffline(null), false)
})

test('counterfactual: a 600ms offline blip followed by online never shows the offline badge', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const transitions = []
  const controller = createSyncOfflineGraceController({
    onChange: (visible) => transitions.push(visible),
  })
  t.after(() => controller.dispose())

  assert.equal(controller.update({ status: 'synced-remote', connectionStatus: 'online' }), false)
  assert.equal(controller.update({ status: 'synced-remote', connectionStatus: 'offline' }), false)

  t.mock.timers.tick(600)
  assert.equal(controller.showOfflineBadge, false, 'still hidden during 600ms reconnect blip')

  assert.equal(controller.update({ status: 'synced-remote', connectionStatus: 'online' }), false)
  t.mock.timers.tick(5000)
  assert.equal(controller.showOfflineBadge, false, 'cancelled timer never fires after recovery')
  assert.deepEqual(transitions, [])
})

test('positive: staying offline >= 4000ms shows the badge and returning online clears it immediately (0ms)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const transitions = []
  const controller = createSyncOfflineGraceController({
    onChange: (visible) => transitions.push(visible),
  })
  t.after(() => controller.dispose())

  controller.update({ status: 'synced-remote', connectionStatus: 'offline' })
  t.mock.timers.tick(2000)
  // Re-updating while still offline must not restart the 4000ms grace window
  controller.update({ status: 'synced-remote', connectionStatus: 'offline' })
  t.mock.timers.tick(1999)
  assert.equal(controller.showOfflineBadge, false, 'not shown at 3999ms')

  t.mock.timers.tick(1)
  assert.equal(controller.showOfflineBadge, true, 'shown at 4000ms')
  assert.deepEqual(transitions, [true])

  // Recovery clears immediately at 0ms without advancing timers
  assert.equal(controller.update({ status: 'synced-remote', connectionStatus: 'online' }), false)
  assert.equal(controller.showOfflineBadge, false, 'cleared at 0ms on online recovery')
  assert.deepEqual(transitions, [true, false])
})

test('useSyncOfflineBadge hook debounces ⚡ offline by 4000ms and clears at 0ms on online recovery', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>')
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)
  t.after(() => {
    act(() => root.unmount())
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv
  })

  function Harness({ storeWithStatus }) {
    const showOfflineBadge = useSyncOfflineBadge(storeWithStatus)
    return showOfflineBadge
      ? React.createElement('span', { className: 'sync-offline-badge' }, '⚡ offline')
      : null
  }

  // 1. 600ms offline blip -> online never renders .sync-offline-badge
  act(() => {
    root.render(React.createElement(Harness, {
      storeWithStatus: { status: 'synced-remote', connectionStatus: 'offline' },
    }))
  })
  assert.equal(container.querySelector('.sync-offline-badge'), null)

  act(() => {
    t.mock.timers.tick(600)
  })
  assert.equal(container.querySelector('.sync-offline-badge'), null)

  act(() => {
    root.render(React.createElement(Harness, {
      storeWithStatus: { status: 'synced-remote', connectionStatus: 'online' },
    }))
  })
  act(() => {
    t.mock.timers.tick(5000)
  })
  assert.equal(container.querySelector('.sync-offline-badge'), null)

  // 2. Staying offline >= 4000ms renders .sync-offline-badge, and online clears it at 0ms
  act(() => {
    root.render(React.createElement(Harness, {
      storeWithStatus: { status: 'synced-remote', connectionStatus: 'offline' },
    }))
  })
  act(() => {
    t.mock.timers.tick(3999)
  })
  assert.equal(container.querySelector('.sync-offline-badge'), null)

  act(() => {
    t.mock.timers.tick(1)
  })
  assert.equal(container.querySelector('.sync-offline-badge')?.textContent, '⚡ offline')

  act(() => {
    root.render(React.createElement(Harness, {
      storeWithStatus: { status: 'synced-remote', connectionStatus: 'online' },
    }))
  })
  assert.equal(container.querySelector('.sync-offline-badge'), null, 'cleared at 0ms when connectionStatus returns online')
})
