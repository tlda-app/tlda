import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { daemonWarningSlot } from '../sync-warning-notices.mjs'

// Run the two production dispatcher cases against the test's notice store
// and event sink without starting an unrelated server or broker.
const source = readFileSync(new URL('../../unified-server.mjs', import.meta.url), 'utf8')
const start = source.indexOf("  if (type === 'daemon-warning') {")
const okStart = source.indexOf("  if (type === 'daemon-sync-ok') {", start)
const end = source.indexOf('\n  }\n', okStart)
assert.ok(start >= 0 && okStart > start && end > okStart)
const dispatch = new vm.Script(`(async () => { ${source.slice(start, end + 4)} })()`)

export function dispatchSyncWarning(msg, notices, emitGlobalEvent) {
  return dispatch.runInNewContext({ type: msg.type, msg, syncWarningNotices: notices,
    publishSyncWarningEvent: notices.publish, daemonWarningSlot, emitGlobalEvent })
}
