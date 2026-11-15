import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { retainPreviewChild } from '../../cli/lib/preview-child.mjs'

test('retained foreground child is reaped after external stop, repeatedly', async () => {
  for (let i = 0; i < 3; i++) {
    const child = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const lifetime = retainPreviewChild(child)
    await once(child.stdout, 'data')
    if (process.platform === 'linux') {
      assert.match(readFileSync(`/proc/${child.pid}/status`, 'utf8'), new RegExp(`PPid:\\s+${process.pid}\\b`))
    }
    process.kill(child.pid, 'SIGTERM')
    await lifetime.exited
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
    if (process.platform === 'linux') assert.equal(existsSync(`/proc/${child.pid}`), false)
  }
})

test('foreground owner forwards termination and waits for its child', async () => {
  const before = process.listenerCount('SIGTERM')
  const child = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const lifetime = retainPreviewChild(child)
  await once(child.stdout, 'data')
  process.emit('SIGTERM')
  await lifetime.exited
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
  assert.equal(process.listenerCount('SIGTERM'), before)
})
