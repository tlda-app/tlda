import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cli/tlda.mjs')
const REV = 'a'.repeat(40)
const OLD = 'b'.repeat(40)

function run(args) {
  return new Promise(resolve => {
    execFile(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000 }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
    })
  })
}

async function mockServer(responses) {
  let calls = 0
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith('/api/projects/demo/build/errors')) {
      res.writeHead(404); res.end('{}'); return
    }
    const body = responses[Math.min(calls++, responses.length - 1)]
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ errors: [], warnings: [], pipelineWarnings: [], lastBuild: new Date().toISOString(), ...body }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) }
}

test('project errors --revision waits past the previous build for the named revision', async () => {
  const mock = await mockServer([
    { building: false, status: 'success', sourceRevision: OLD, acceptSeq: 1 },
    { building: true, queued: true, status: 'building', sourceRevision: OLD, acceptSeq: 2 },
    { building: false, status: 'success', sourceRevision: REV, acceptSeq: 2 },
  ])
  try {
    const res = await run(['project', 'errors', 'demo', '--revision', REV.slice(0, 12), '--server', mock.url, '--token', 't'])
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, new RegExp(`Revision: ${REV} \\(submission 2, success\\)`))
  } finally {
    await mock.close()
  }
})

test('project errors --revision gives up after --timeout and says what the server built', async () => {
  const mock = await mockServer([{ building: false, status: 'success', sourceRevision: OLD, acceptSeq: 1 }])
  try {
    const res = await run(['project', 'errors', 'demo', '--revision', REV, '--timeout', '3', '--server', mock.url, '--token', 't'])
    assert.equal(res.status, 1)
    assert.match(res.stderr, new RegExp(`No finished build of ${REV} after 3 s\\. The server's latest build is ${OLD} \\(submission 1, success\\)`))
  } finally {
    await mock.close()
  }
})
