import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import express from 'express'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const configDir = mkdtempSync(join(tmpdir(), 'tlda-errors-config-'))
const previousConfig = process.env.TLDA_CONFIG_DIR
process.env.TLDA_CONFIG_DIR = configDir
writeFileSync(join(configDir, 'server.yaml'), '{}\n')
writeFileSync(join(configDir, 'daemon.yaml'), JSON.stringify({
  environments: { default: 'test', values: { test: {
    database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '',
  } } },
}))
after(() => {
  if (previousConfig === undefined) delete process.env.TLDA_CONFIG_DIR
  else process.env.TLDA_CONFIG_DIR = previousConfig
  rmSync(configDir, { recursive: true, force: true })
})
const { default: projectsRouter } = await import('../routes/projects.mjs')
const { BuildQueueStore } = await import('./build-queue-store.mjs')
const { createDispatcherWithOptions } = await import('./build-dispatch.mjs')
const { closeProjectStore, createProject, initProjectStore } = await import('./project-store.mjs')

const exec = promisify(execFile)

test('real CLI errors --wait polls a re-admitted revision until its new attempt finishes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-errors-wait-'))
  await initProjectStore(root)
  const queueStore = new BuildQueueStore(':memory:')
  let worker
  const dispatcher = createDispatcherWithOptions({
    start(_job, handlers) { worker = handlers; return { cancel() {} } },
  }, { store: queueStore })
  createProject({ name: 'paper', documentRoots: ['main.tex'] })
  const first = await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1' })
  await worker.onExit(8, null, 'old attempt failed')
  const retry = await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1' }, { retryTerminal: true })
  assert.ok(retry.id > first.id)

  const app = express()
  let polls = 0
  let settlement
  app.use((req, res, next) => {
    if (req.path.endsWith('/build/errors')) {
      polls++
      if (polls === 1) res.on('finish', () => {
        settlement = worker.onExit(7, null, 'new attempt failed')
      })
    }
    next()
  })
  app.use('/api/projects', projectsRouter)
  const server = await new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
  t.after(async () => {
    await settlement
    await new Promise(resolve => server.close(resolve))
    queueStore.close()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${server.address().port}`
  const status = await (await fetch(`${url}/api/projects/paper/build/status`)).json()
  const cli = join(import.meta.dirname, '../../cli/tlda.mjs')
  const shownStatus = await exec(process.execPath, [cli, 'project', 'status', 'paper', '--server', url], { timeout: 15000 })
  const { stdout, stderr } = await exec(process.execPath, [
    cli, 'project', 'errors', 'paper', '--wait', '--server', url,
  ], { env: { ...process.env }, timeout: 15000 })
  assert.ok(polls >= 2, `expected waiting and terminal polls, got ${polls}`)
  assert.equal(status.sourceRevision, 'r1')
  assert.equal(status.acceptSeq, retry.id)
  assert.equal(status.status, 'building')
  assert.match(shownStatus.stdout, new RegExp(`Revision: r1 \\(submission ${retry.id}\\)`))
  assert.match(shownStatus.stdout, /this log may be from an earlier attempt/)
  assert.match(shownStatus.stdout, /old attempt failed/)
  assert.doesNotMatch(shownStatus.stdout, /IN FLIGHT|from the completed build/)
  assert.match(stderr, /Waiting for build/)
  assert.match(stdout, /new attempt failed/)
  assert.match(stdout, new RegExp(`Revision: r1 \\(submission ${retry.id}, error\\)`))
  assert.doesNotMatch(stdout, /old attempt failed/)
  const errors = await (await fetch(`${url}/api/projects/paper/build/errors`)).json()
  assert.equal(errors.sourceRevision, 'r1')
  assert.equal(errors.acceptSeq, retry.id)
  assert.equal(errors.building, false)
})
