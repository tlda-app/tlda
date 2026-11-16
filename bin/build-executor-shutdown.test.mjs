import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const run = promisify(execFile)
const probe = fileURLToPath(new URL('../server/lib/fixtures/build-executor-shutdown-probe.mjs', import.meta.url))
const entry = new URL('./build-executor.mjs', import.meta.url).href

for (const scenario of ['SIGTERM', 'SIGINT', 'signal-during-spawn', 'close-during-spawn', 'closed-at-spawn', 'close-during-fetch', 'signal-during-fetch', 'overlap-preparation', 'priority-during-fetch', 'cancel-failure', 'health-ownership', 'startup-timing', 'fetch-timing-failure', 'legacy-worker-timing']) {
  test(`executor lifetime: ${scenario}`, async () => {
    const { stdout } = await run(process.execPath, ['--experimental-test-module-mocks', probe, entry, scenario], { timeout: 10000 })
    assert.ok(stdout.includes(`PASS ${scenario}`))
  })
}
