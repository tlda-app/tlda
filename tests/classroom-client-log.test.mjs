import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createClassroomBackend } from '../server/classroom-app.mjs'

// The Classroom back end receives its front end's and published pages' fault
// reports, from the configured reader origin, as JSON or as a text beacon.
test('the Classroom back end appends reader fault reports to its declared client log', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'classroom-client-log-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const files = join(root, 'files'), clientLogFile = join(root, 'client.log')
  fs.mkdirSync(files)
  const previousToken = process.env.TLDA_TOKEN_AGENT
  process.env.TLDA_TOKEN_AGENT = randomUUID()
  t.after(() => { if (previousToken == null) delete process.env.TLDA_TOKEN_AGENT; else process.env.TLDA_TOKEN_AGENT = previousToken })
  assert.throws(() => createClassroomBackend({ database: join(root, 'refused.db'), filesRoot: files, roomsRoot: files,
    buildInfoPath: join(root, 'none.json') }), /explicit absolute clientLogFile/)
  const backend = createClassroomBackend({ database: join(root, 'classroom.db'), filesRoot: files, roomsRoot: files, clientLogFile,
    readerUrls: ['https://reader.example/'], buildInfoPath: join(root, 'none.json') })
  t.after(() => backend.close())
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${backend.server.address().port}/api/log`
  const origin = { Origin: 'https://reader.example' }

  const preflight = await fetch(url, { method: 'OPTIONS', headers: { ...origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://reader.example')

  const beacon = await fetch(url, { method: 'POST', headers: { ...origin, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ level: 'error', ns: 'doc-fault', msg: 'beacon fault' }) })
  assert.equal(beacon.status, 200)
  const batch = await fetch(url, { method: 'POST', headers: { ...origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deliveryId: 'one', entries: [{ level: 'warn', ns: 'classroom', msg: 'logger entry' }] }) })
  assert.equal(batch.status, 200)
  const lines = fs.readFileSync(clientLogFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => [line.ns, line.msg]), [['doc-fault', 'beacon fault'], ['classroom', 'logger entry']])

  const oversized = await fetch(url, { method: 'POST', headers: { ...origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg: 'x'.repeat(300 * 1024) }) })
  assert.equal(oversized.status, 413)
  assert.equal(fs.readFileSync(clientLogFile, 'utf8').trim().split('\n').length, 2)
})
