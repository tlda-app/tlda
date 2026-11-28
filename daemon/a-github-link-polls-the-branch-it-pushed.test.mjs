/**
 * **A `--github` link polls the branch it pushed.**
 *
 * `tlda project link --github` pushes the checkout's current branch to the new
 * repository and sends `{ kind: 'git', remote: 'github', branch }` to the
 * daemon. The daemon's link handler accepted `kind` and `remote` but not
 * `branch`, so the binding carried no branch and the remote poller fell back to
 * `main` (`git-sync-manager.mjs`, `branch: item.branch || 'main'`). A checkout
 * linked from any other branch polled a branch that does not exist.
 *
 * The handler is the daemon's own source, evaluated with the real git sync
 * manager recording the binding; only the server-facing calls are stubbed.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parse } from 'espree'
import { createGitSyncManager } from './git-sync-manager.mjs'

const sourceRoot = path.resolve(import.meta.dirname, '..')
const daemonSource = fs.readFileSync(path.join(sourceRoot, 'bin/fleet-daemon.mjs'), 'utf8')
const declaration = parse(daemonSource, { ecmaVersion: 'latest', sourceType: 'module', range: true }).body
  .find(node => node.type === 'FunctionDeclaration' && node.id.name === 'rpcLinkProjectSource')
const linkSource = daemonSource.slice(...declaration.range)
const quiet = { info() {}, warn() {}, error() {} }

test('the binding a --github link records carries the pushed branch', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-github-branch-')))
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'trunk')
  fs.writeFileSync(path.join(checkout, 'paper.md'), '# Paper\n')
  git('add', 'paper.md')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'start')
  const manager = createGitSyncManager({ bindingsFile: path.join(root, 'bindings.json'), daemonId: 'test:test', server: 'http://127.0.0.1:9', log: quiet })
  t.after(async () => {
    await manager.closeAll()
    fs.rmSync(root, { recursive: true, force: true })
  })
  // An existing binding: the relink path reaches the binding without seeding history.
  manager.bindSource('paper', checkout, { documentRoots: ['paper.md'] })
  const sourceSync = {
    assertCanBindSource: manager.assertCanBindSource, bindingStatus: manager.bindingStatus,
    bindSource: manager.bindSource, unbindSource: manager.unbindSource, bindingRecords: manager.bindingRecords,
    sync: async () => {},
    standOnWorkBranch: async () => ({ ok: true, status: 'stub' }),
    submit: async () => ({ ok: true, status: 'stub' }),
  }
  const link = new Function('sourceSync', 'sendMsgWithReply', 'log', `
    const requireTeachingOperation = async () => {};
    const daemonQuietWindowPrecheck = async () => {};
    const assertLinkNamesThisDaemonsServer = () => {};
    const courseItemLinkRefusal = () => null;
    const applyProjectWorldOwnership = () => {};
    let serverProjects = [];
    ${linkSource}
    return rpcLinkProjectSource;
  `)(sourceSync, async () => ({ ok: true }), quiet)

  await link({ project: 'paper', sourceDir: checkout, projectMetadata: { name: 'paper' }, documentRoots: ['paper.md'],
    kind: 'git', remote: 'github', branch: 'trunk' })
  const binding = manager.bindingRecords().find(item => item.project === 'paper')
  assert.equal(binding.remote, 'github', 'positive control: the remote reaches the binding')
  assert.equal(binding.branch, 'trunk', 'the pushed branch reaches the binding the poller reads')
})
