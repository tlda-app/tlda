import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('operator cancel route and actual CLI report queue records, no-op, and refusals', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-cancel-route-'))
  const previousConfig = process.env.TLDA_CONFIG_DIR
  const previousEnv = process.env.TLDA_ENV
  process.env.TLDA_CONFIG_DIR = root
  process.env.TLDA_ENV = 'local'
  const { initConfig } = await import('../../shared/config.mjs')
  initConfig()
  const { default: projectRoutes } = await import('./projects.mjs')
  const { initBuildDispatcher } = await import('../lib/build-dispatch.mjs')
  const { initProjectStore, createProject, closeProjectStore } = await import('../lib/project-store.mjs')
  const { initAuth } = await import('../lib/auth.mjs')
  await initProjectStore(join(root, 'projects'))
  await createProject({ name: 'paper', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  initAuth({ tokenGating: false })
  const queue = initBuildDispatcher()
  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    queue.store.close()
    await closeProjectStore()
    if (previousConfig === undefined) delete process.env.TLDA_CONFIG_DIR
    else process.env.TLDA_CONFIG_DIR = previousConfig
    if (previousEnv === undefined) delete process.env.TLDA_ENV
    else process.env.TLDA_ENV = previousEnv
    rmSync(root, { recursive: true, force: true })
  })
  const row = queue.store.admit({ project: 'paper', revision: 'r1', daemonId: 'daemon', branch: 'main', fractionalPriority: 0 }).row
  const response = await fetch(`${base}/api/projects/paper/builds/cancel`, { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { project: 'paper', builds: [
    { id: row.id, revision: 'r1', state: 'killed', reason: 'cancelled', action: 'cancelled' },
  ] })
  const cli = fileURLToPath(new URL('../../cli/tlda.mjs', import.meta.url))
  const run = (...args) => promisify(execFile)(process.execPath, [cli, 'build', 'cancel', ...args, '--server', base], { env: process.env })
  assert.match((await run('paper')).stdout, /paper: nothing pending or running/)
  queue.store.admit({ project: 'paper', revision: 'r2', daemonId: 'daemon', branch: 'main', fractionalPriority: 0 })
  assert.match((await run('paper')).stdout, /submission \d+, revision r2: cancelled \(queue state: killed; cancelled\)/)
  await assert.rejects(run('missing'), error => error.code === 1 && /Project not found/.test(error.stderr))
  await assert.rejects(run(), error => error.code === 1 && /Usage: tlda build cancel <project>/.test(error.stderr))
  assert.match((await run('--help')).stdout, /tlda build cancel <project>/)
  const oldToken = process.env.TLDA_TOKEN_AGENT
  process.env.TLDA_TOKEN_AGENT = 'cancel-test-token'
  try {
    initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
    const denied = await fetch(`${base}/api/projects/paper/builds/cancel`, { method: 'POST' })
    assert.equal(denied.status, 401)
  } finally {
    initAuth({ tokenGating: false })
    if (oldToken === undefined) delete process.env.TLDA_TOKEN_AGENT
    else process.env.TLDA_TOKEN_AGENT = oldToken
  }
})
