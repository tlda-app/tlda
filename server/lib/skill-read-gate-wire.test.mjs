import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseCodexRecord } from '../../agent-runtime/codex-activity.mjs'
import { activityEventMessage } from '../../agent-runtime/activity-send.mjs'
import { FleetStore } from './fleet-store.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { helloAndWelcome, openDaemonSocket } from './test-support/broker-daemon.mjs'

async function until(check, message) {
  const deadline = Date.now() + 90_000
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(typeof message === 'function' ? message() : message)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function unusedPort() {
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  return port
}

test('Codex attachment cat clears a queued report block while unread skills still block', { ...NEED_NATS, timeout: 180_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-skill-gate-wire-'))
  const refs = join(dir, 'inbox-refs')
  const file = join(refs, 'sender', '2026-11-10', 'event-123', 'SKILL.md')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, '---\nname: writer\n---\nRead the whole skill.\n')
  const previous = process.env.TLDA_INBOX_REFS_DIR
  process.env.TLDA_INBOX_REFS_DIR = refs
  const db = join(dir, 'fleet.db')
  const store = new FleetStore(db, { taskDoc: false })
  for (const id of ['read', 'unread', 'other-required']) {
    await store.upsertAgent({ id, friendly_name: id, labels: [], registered_at: new Date().toISOString() })
  }
  store.close()
  const rules = join(dir, 'qualifications.json')
  writeFileSync(rules, JSON.stringify({ rules: [
    { tool: 'tlda/report', requires: ['writer'] },
    { tool: 'tlda/report-pair', requires: ['writer', 'verification-before-completion'] },
  ] }))
  const broker = await startTestBroker(dir)
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: db, TLDA_QUALIFICATIONS_FILE: rules, TLDA_DEV_SERVER: '1',
      TLDA_TLS_CERT: join(dir, 'absent.pem'), TLDA_TLS_KEY: join(dir, 'absent.key'),
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', ...broker.serverEnv, TLDA_ENV: 'wire-test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', b => { output += b })
  child.stderr.on('data', b => { output += b })
  let daemon
  t.after(async () => {
    await daemon?.close()
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGTERM')
      await exited
    }
    broker.stop()
    if (previous === undefined) delete process.env.TLDA_INBOX_REFS_DIR
    else process.env.TLDA_INBOX_REFS_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  await until(() => {
    if (child.exitCode !== null) throw new Error(output)
    return output.includes('Unified server running') && output.includes('[broker] daemon link started')
  }, () => `server failed to start: ${output}`)
  const get = async (route, params = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}?${new URLSearchParams(params)}`)
    assert.equal(res.status, 200)
    return res.json()
  }
  daemon = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'skill-probe', envName: 'test' })
  await helloAndWelcome(daemon, { machineId: 'skill-probe', envName: 'test' })
  const state = id => get(`/api/education/skills/${id}`)
  const gate = (id, tool = 'tlda/report') => get(`/api/education/check/${id}`, { tool })
  const pendingBlock = async (id, tool) => {
    daemon.send(activityEventMessage(id, { tool, input: {}, status: 'started' }))
    await until(async () => (await state(id)).owed.length > 0, 'report activity was not processed')
  }
  const read = async id => {
    const event = parseCodexRecord({ type: 'response_item', timestamp: new Date().toISOString(), payload: {
      type: 'function_call', name: 'exec_command', call_id: `read-${id}`,
      arguments: JSON.stringify({ cmd: `cat '${file}'` }),
    } })
    const block = event.blocks[0]
    const message = activityEventMessage(id, { tool: block.name, input: block.input, status: 'started' })
    assert.equal(message.tool, 'Bash')
    assert.equal(message.skill_reads[0]?.skillKey, 'skill:writer')
    daemon.send(message)
    await until(async () => (await state(id)).read.includes('writer'), 'Codex attachment read was not credited')
  }
  assert.deepEqual((await gate('unread')).skills, ['writer'], 'an unread required skill must still block')
  await pendingBlock('other-required', 'tlda/report-pair')
  await read('other-required')
  assert.deepEqual((await gate('other-required', 'tlda/report-pair')).skills, ['verification-before-completion'],
    'reading one skill must preserve the other requirement')
  await pendingBlock('read', 'tlda/report')
  await read('read')
  assert.deepEqual((await state('read')).owed, [], 'the complete read has cleared the debt')
  assert.deepEqual(await gate('read'), {}, 'the next report must not return the obsolete pending block')
})
