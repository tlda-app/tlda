import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
import { pathToFileURL } from 'node:url'
import { parse } from 'espree'
import express from 'express'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { validateProjectLinkRestore } from './project-link-restore.mjs'
import { resolveMintCwd } from './mint-cwd.mjs'
import { mintableProjects } from '../server/lib/spawn-routing.mjs'

const sourceRoot = path.resolve(import.meta.dirname, '..')
// The project routes read the server's config when they load. Give them this
// test's own (empty) config, not the person's ~/.config/tlda, before loading.
process.env.TLDA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-link-restore-config-'))
fs.writeFileSync(path.join(process.env.TLDA_CONFIG_DIR, 'server.yaml'), '')
const { default: projectRoutes } = await import('../server/routes/projects.mjs')
const { initProjectStore, closeProjectStore, createProject, readProject, updateProject } = await import('../server/lib/project-store.mjs')
const daemonSource = fs.readFileSync(path.join(sourceRoot, 'bin/fleet-daemon.mjs'), 'utf8')
const declarations = parse(daemonSource, { ecmaVersion: 'latest', sourceType: 'module', range: true }).body
const declaration = declarations.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'rpcLinkProjectSource')
const linkSource = daemonSource.slice(...declaration.range)
const quiet = { info() {}, warn() {}, error() {} }

test('real link CLI restores a local clone without a source transaction; ordinary link is the counterfactual', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-link-restore-')))
  const checkout = path.join(root, 'checkout')
  const config = path.join(root, 'config')
  fs.mkdirSync(config)
  fs.writeFileSync(path.join(config, 'server.yaml'), '')
  fs.writeFileSync(path.join(config, 'daemon.yaml'), 'machineId: test\nenvironments:\n  default: test\n  values:\n    test:\n      database: http://127.0.0.1:9\n      store: http://127.0.0.1:9\n      licenseKey: ""\n')
  // This protocol test has no deployed runtime or live server. Stub only the
  // deployment-window dependency; the CLI, RPC handler, Git and store are real.
  const guardUrl = pathToFileURL(path.join(sourceRoot, 'shared/teaching-guard.mjs')).href
  const loader = path.join(root, 'test-window.mjs')
  fs.writeFileSync(loader, `import { mock } from 'node:test';\nconst guard = await import(${JSON.stringify(guardUrl)});\nmock.module(${JSON.stringify(guardUrl)}, { namedExports: { ...guard, requireTeachingOperation: async () => 'isolated protocol test' } });\n`)
  execFileSync('git', ['clone', '--quiet', '--local', '--single-branch', '--branch', 'main', sourceRoot, checkout])
  const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim()
  // The ordinary link commits in this clone; it must not depend on the
  // machine's global git identity.
  git('config', 'user.name', 'Link restore test')
  git('config', 'user.email', 'link-restore@example.test')
  fs.appendFileSync(path.join(checkout, 'package.json'), '\n')
  git('add', 'package.json')
  fs.appendFileSync(path.join(checkout, 'README.md'), '\nRestore preservation test.\n')
  const snapshot = () => ({ branch: git('branch', '--show-current'), head: git('rev-parse', 'HEAD'),
    refs: git('for-each-ref', '--format=%(refname) %(objectname)'), status: git('status', '--porcelain'),
    index: fs.readFileSync(path.join(checkout, '.git/index')),
    readme: fs.readFileSync(path.join(checkout, 'README.md')), unrelated: fs.readFileSync(path.join(checkout, 'package.json')),
  })
  const before = snapshot()
  const store = path.join(root, 'store')
  await initProjectStore(store)
  createProject({ name: 'existing', documentRoots: [{ path: 'README.md', format: 'markdown' }], title: 'Original title' })
  await updateProject('existing', { sourceRevision: 'a'.repeat(40), lastBuild: '2026-01-01T00:00:00Z' })
  const originalProject = await readProject('existing')
  const app = express()
  app.use(express.json())
  const requests = []
  app.use((req, _res, next) => { requests.push([req.method, req.url]); next() })
  app.use('/api/projects', projectRoutes)
  const http = createServer(app)
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const server = `http://127.0.0.1:${http.address().port}`
  const manager = createGitSyncManager({ bindingsFile: path.join(root, 'bindings.json'), daemonId: 'test:test', server, log: quiet })
  let acceptRegistration = true
  const registration = []
  const calls = []
  const sourceSync = {
    assertCanBindSource: manager.assertCanBindSource, bindingStatus: manager.bindingStatus,
    bindSource: manager.bindSource, unbindSource: manager.unbindSource, bindingRecords: manager.bindingRecords,
    sync: async () => { calls.push('sync') },
    standOnWorkBranch: async project => {
      calls.push('stand')
      return createGitProjectSync({ sourceDir: checkout, project, daemonId: 'test:test',
        bindingId: manager.bindingStatus(project, checkout).binding.bindingId, documentRoots: ['README.md'], log: quiet }).standOnWorkBranch()
    },
    submit: async () => { calls.push('submit'); return { status: 'counterfactual-submit', ok: true } },
  }
  const daemonApi = async (method, endpoint, body) => {
    const response = await fetch(server + endpoint, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
    return result
  }
  const link = new Function('sourceSync', 'daemonApi', 'validateProjectLinkRestore', 'sendMsgWithReply', 'log', `
    const daemonQuietWindowPrecheck = async () => {};
    const assertLinkNamesThisDaemonsServer = () => {};
    const courseItemLinkRefusal = () => null;
    const applyProjectWorldOwnership = () => {};
    let serverProjects = [];
    ${linkSource}
    return rpcLinkProjectSource;
  `)(sourceSync, daemonApi, validateProjectLinkRestore, async message => {
    registration.push(message)
    return { ok: acceptRegistration }
  }, quiet)
  const socketPath = daemonLifecycleSocketPath(config, 'test')
  const socket = createSocketServer({ allowHalfOpen: true }, connection => {
    let raw = ''
    connection.setEncoding('utf8')
    connection.on('data', data => { raw += data })
    connection.on('end', async () => {
      try {
        const request = JSON.parse(raw)
        assert.equal(request.op, 'project-source-link')
        connection.end(JSON.stringify({ ok: true, result: await link(request.params) }) + '\n')
      } catch (error) { connection.end(JSON.stringify({ ok: false, error: error.message }) + '\n') }
    })
  })
  await new Promise(resolve => socket.listen(socketPath, resolve))
  t.after(async () => {
    await manager.closeAll()
    await Promise.all([new Promise(resolve => socket.close(resolve)), new Promise(resolve => http.close(resolve))])
    await closeProjectStore()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const cli = async args => {
    const child = spawn(process.execPath, ['--experimental-test-module-mocks', '--import', loader, path.join(sourceRoot, 'cli/tlda.mjs'), '--env', 'test', 'project', 'link', ...args, '--server', server], {
      cwd: checkout, env: { ...process.env, TLDA_CONFIG_DIR: config, TLDA_ENV: 'test', TLDA_TOKEN: 'test-token' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', value => { stdout += value })
    child.stderr.on('data', value => { stderr += value })
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
    return { code, stdout, stderr }
  }

  await t.test('nonexistent project is refused by CLI/daemon and by server write boundary', async () => {
    const missing = await cli(['absent', 'README.md', '--restore'])
    assert.notEqual(missing.code, 0)
    assert.match(missing.stderr, /Project not found/)
    assert.deepEqual(manager.bindingRecords(), [])
    const response = await fetch(server + '/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'absent', restore: true, documentRoots: ['README.md'] }) })
    assert.equal(response.status, 404)
    assert.equal(await readProject('absent'), null)
    assert.deepEqual(snapshot(), before)
  })
  await t.test('restoration and repeat preserve the checkout and project history', async () => {
    for (let run = 0; run < 2; run++) {
      const result = await cli(['existing', 'README.md', '--restore'])
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /Restored binding for "existing"/)
      assert.match(result.stdout, /Checkout remains on main; files and index unchanged/)
      assert.deepEqual(snapshot(), before)
      if (run === 0) manager.bindSource('existing', checkout, { kind: 'git', remote: 'origin', mirrorMode: 'fast-forward' })
    }
    const retainedBinding = manager.bindingStatus('existing', checkout).binding
    assert.equal(retainedBinding.kind, 'git')
    assert.equal(retainedBinding.remote, 'origin')
    assert.equal(retainedBinding.mirrorMode, 'fast-forward')
    assert.deepEqual(calls, [], 'restore never starts sync, changes branch, or submits')
    const record = await readProject('existing')
    assert.deepEqual(record.documentRoots, [{ path: 'README.md', format: 'markdown' }])
    for (const key of Object.keys(originalProject).filter(key => key !== 'documentRoots')) assert.deepEqual(record[key], originalProject[key], key)
    const bindings = manager.bindingRecords().map(binding => ({ ...binding, daemonKey: 'test:test' }))
    assert.equal(mintableProjects([record], bindings, { machine_id: 'test', env_name: 'test' })[0].name, 'existing')
    assert.equal(resolveMintCwd({ project: 'existing', getProjectSourceDir: manager.getSourceDir }), checkout)
    assert.equal(registration.length, 2)
    assert.ok(registration.every(message => message.type === 'source-bindings-set'))
    assert.ok(requests.every(([method, endpoint]) => method === 'GET' || endpoint === '/api/projects'), JSON.stringify(requests))
  })
  await t.test('different binding and unsafe roots refuse before metadata or source writes', async () => {
    await assert.rejects(link({ project: 'existing', sourceDir: root, documentRoots: ['README.md'], restore: true }), /already bound to another checkout/)
    await assert.rejects(link({ project: 'existing', sourceDir: checkout, documentRoots: ['../outside.md'], restore: true }), /invalid restore document root/)
    await assert.rejects(link({ project: 'existing', sourceDir: checkout, documentRoots: ['README.md'], restore: true, seedBranch: 'main' }), /cannot be combined/)
    assert.deepEqual(snapshot(), before)
  })
  await t.test('unacknowledged registration does not claim success or retain a new binding', async () => {
    manager.unbindSource('existing', checkout)
    acceptRegistration = false
    const result = await cli(['existing', 'README.md', '--restore'])
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /document roots were declared, but checkout registration was not confirmed/)
    assert.match(result.stderr, /the new local binding was removed/)
    assert.doesNotMatch(result.stdout, /Restored binding/)
    assert.deepEqual(manager.bindingRecords(), [])
    assert.deepEqual(snapshot(), before)
    acceptRegistration = true
    assert.equal((await cli(['existing', 'README.md', '--restore'])).code, 0)
  })
  await t.test('ordinary link remains the counterfactual that commits and switches the same clone', async () => {
    const result = await cli(['existing', 'README.md'])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(calls, ['sync', 'stand', 'submit'])
    assert.equal(git('branch', '--show-current'), 'tlda/existing')
    assert.notEqual(git('rev-parse', 'HEAD'), before.head)
    assert.equal(git('show', 'HEAD:package.json'), before.unrelated.toString().trim())
    assert.equal(git('show', 'HEAD:README.md'), before.readme.toString().trim())
  })
})
