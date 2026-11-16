import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cli/tlda.mjs')
const REV = 'a'.repeat(40)
const DAEMON_YAML = `environments:
  default: local
  values:
    local:
      database: https://db.example
      store: https://store.example
      licenseKey: ""
regions:
  cwd:
    - cwd
profiles:
  wd:
    read:
      allow:
        - cwd
      deny: []
grants:
  localhost: wd
models:
  default: gpt
  values:
    gpt:
      id: gpt
      harness:
        kind: codex
        required: []
        preferences: []
        controls: true
default: wd
`
const OLD = 'b'.repeat(40)

function run(args, { cwd, env } = {}) {
  return new Promise(resolve => {
    execFile(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, cwd, env: env && { ...process.env, ...env } }, (error, stdout, stderr) => {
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

test('project errors --revision checks ancestry in the bound checkout, not the cwd', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-errors-rev-'))
  const checkout = path.join(root, 'checkout')
  const elsewhere = path.join(root, 'elsewhere')
  const bound = path.join(root, 'config-bound')
  const unbound = path.join(root, 'config-unbound')
  for (const dir of [checkout, elsewhere, bound, unbound]) fs.mkdirSync(dir)
  const git = (...a) => execFileSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).trim()
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'edit')
  const edit = git('rev-parse', 'HEAD')
  git('commit', '-q', '--allow-empty', '-m', 'later')
  const later = git('rev-parse', 'HEAD')
  for (const dir of [bound, unbound]) {
    fs.writeFileSync(path.join(dir, 'daemon.yaml'), DAEMON_YAML)
    fs.writeFileSync(path.join(dir, 'server.yaml'), '')
  }
  // The active environment is `local`, so the bindings carry its suffix.
  fs.writeFileSync(path.join(bound, 'source-bindings.local.json'), JSON.stringify({ demo: { sourceDir: checkout } }))
  const mock = await mockServer([{ building: false, status: 'success', sourceRevision: later, acceptSeq: 3 }])
  const args = ['project', 'errors', 'demo', '--revision', edit, '--timeout', '3', '--server', mock.url, '--token', 't']
  try {
    const covered = await run(args, { cwd: elsewhere, env: { TLDA_CONFIG_DIR: bound, TLDA_ENV: '' } })
    assert.equal(covered.status, 0, covered.stderr)
    assert.match(covered.stdout, new RegExp(`Revision: ${later} \\(submission 3, success\\)`))
    const exact = await run(args, { cwd: elsewhere, env: { TLDA_CONFIG_DIR: unbound, TLDA_ENV: '' } })
    assert.equal(exact.status, 1)
    assert.match(exact.stderr, /No bound checkout of demo on this machine, so ancestry can't be checked here; waiting for an exact build/)
  } finally {
    await mock.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
