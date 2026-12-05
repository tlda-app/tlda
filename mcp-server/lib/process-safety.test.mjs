import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { appendExitLog } from './process-safety.mjs'

const moduleUrl = new URL('./process-safety.mjs', import.meta.url).href

// A child that installs the MCP process handlers, then keeps writing to stdout
// and stderr as a live server would. The parent closes both read ends, which is
// what a client that has gone away leaves behind.
function childScript(logPath) {
  return `
    import { installProcessSafety } from ${JSON.stringify(moduleUrl)}
    installProcessSafety({ logPath: ${JSON.stringify(logPath)} })
    setInterval(() => { process.stdout.write('{"jsonrpc":"2.0"}\\n'); process.stderr.write('[fleet] still here\\n') }, 5)
  `
}

test('a write to a closed stdout exits the process and logs the failure once', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-epipe-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const logPath = path.join(dir, 'exit.log')
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript(logPath)], { stdio: ['pipe', 'pipe', 'pipe'] })
  // Kept open: this child must leave because of the dead output, not stdin end.
  await new Promise(resolve => child.stdout.once('data', resolve))
  child.stdout.destroy()
  child.stderr.destroy()

  const exited = await Promise.race([
    new Promise(resolve => child.once('exit', code => resolve({ code }))),
    new Promise(resolve => setTimeout(() => resolve(null), 5000)),
  ])
  if (!exited) child.kill('SIGKILL')
  child.stdin.end()

  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  assert.ok(exited, `the process must exit once its client is gone; the log held ${lines.length} lines`)
  assert.equal(exited.code, 0)
  assert.equal(lines.filter(line => /EPIPE/.test(line)).length, 1, lines.slice(0, 5).join('\n'))
  assert.ok(lines.length <= 2, `one failure line and the exit catch-all, got ${lines.length}`)
})

test('the exit log rotates instead of growing past its cap', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-exit-log-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const logPath = path.join(dir, 'exit.log')
  const line = `${'x'.repeat(99)}\n`
  for (let i = 0; i < 50; i++) appendExitLog(line, { logPath, maxBytes: 1000 })
  assert.ok(fs.statSync(logPath).size <= 1000)
  assert.ok(fs.statSync(`${logPath}.1`).size <= 1000)
  assert.equal(fs.readdirSync(dir).length, 2)
})
