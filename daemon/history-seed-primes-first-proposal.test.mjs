import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as shadowMirror from './shadow-mirror.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { historySeedRef } from '../shared/history-seed-ref.mjs'

const { prepareProjectHistorySeed } = shadowMirror

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function sourceWatcher() {
  const watcher = new EventEmitter()
  watcher.add = () => {}
  watcher.unwatch = async () => {}
  watcher.close = async () => {}
  return watcher
}

// Six commits over a qmd root plus fellow travellers, with a stale render
// output beside the root so the filter drops something and the filtered head
// actually rewrites its SHAs — the state a filtered seed is in whenever the
// source tree holds anything outside the closure.
function buildFixture(root) {
  const dir = join(root, 'fixture')
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'fixture')
  git(dir, 'config', 'user.email', 'fixture@example.test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  const commit = message => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', message) }
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv1\n')
  writeFileSync(join(dir, 'notes.txt'), 'n1\n')
  commit('c1')
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv2\n')
  commit('c2')
  writeFileSync(join(dir, 'data.csv'), 'a,b\n1,2\n')
  commit('c3')
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv3\n')
  writeFileSync(join(dir, 'notes.txt'), 'n2\n')
  commit('c4')
  writeFileSync(join(dir, 'img.png'), 'fakepng\n')
  commit('c5')
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv4\n')
  writeFileSync(join(dir, 'page.html'), '<html>stale render</html>\n')
  commit('c6')
  return dir
}

const quiet = { info() {}, warn() {}, error() {} }

test('a filtered history seed carries its unfiltered tip as the negotiation prime', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-seed-prime-shape-'))
  try {
    const sourceDir = buildFixture(root)
    const history = await prepareProjectHistorySeed({ project: 'probe-prime', sourceDir, documentRoots: ['page.qmd'], log: quiet })
    try {
      assert.equal(history.empty, false)
      assert.notEqual(history.head, history.seed, 'the filter dropped the stale render, so the filtered head rewrites its SHAs')
      assert.deepEqual(history.prime, { repositoryDir: sourceDir, revision: history.seed })
    } finally {
      await history.cleanup?.()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('historySeedPushSpecs orders the filtered head before its prime, and leaves existing shapes at one push', () => {
  assert.equal(typeof shadowMirror.historySeedPushSpecs, 'function')
  const { historySeedPushSpecs } = shadowMirror
  assert.deepEqual(
    historySeedPushSpecs({ head: 'h', seed: 's', sourceDir: '/src', repositoryDir: '/flt', prime: { repositoryDir: '/src', revision: 's' } }),
    [{ repositoryDir: '/flt', revision: 'h' }, { repositoryDir: '/src', revision: 's' }],
  )
  // A project adopted from existing shadow history carries no prime: one push,
  // exactly as before.
  assert.deepEqual(
    historySeedPushSpecs({ head: 'h', sourceDir: '/src', repositoryDir: '/src' }),
    [{ repositoryDir: '/src', revision: 'h' }],
  )
})

test('the primed server holds the unfiltered tip, so the first proposal negotiates two objects instead of full ancestry', { timeout: 120000 }, async () => {
  assert.equal(typeof shadowMirror.historySeedPushSpecs, 'function')
  const { historySeedPushSpecs } = shadowMirror
  const root = mkdtempSync(join(tmpdir(), 'tlda-seed-prime-push-'))
  let managerA = null
  let managerB = null
  let history = null
  try {
    const sourceDir = buildFixture(root)
    const bareA = join(root, 'a.git')
    const bareB = join(root, 'b.git')
    execFileSync('git', ['init', '--bare', '-q', bareA])
    execFileSync('git', ['init', '--bare', '-q', bareB])
    history = await prepareProjectHistorySeed({ project: 'probe-prime', sourceDir, documentRoots: ['page.qmd'], log: quiet })
    assert.equal(history.empty, false)

    const specs = historySeedPushSpecs(history)
    assert.equal(specs.length, 2)
    assert.deepEqual(specs[0], { repositoryDir: history.repositoryDir, revision: history.head })
    assert.deepEqual(specs[1], { repositoryDir: sourceDir, revision: history.seed })

    managerA = createGitSyncManager({
      bindingsFile: join(root, 'bindings-a.json'), daemonId: 'mini:testing',
      server: 'http://127.0.0.1:9/', remoteUrlFor: () => bareA, watch: () => sourceWatcher(), log: quiet,
    })
    managerB = createGitSyncManager({
      bindingsFile: join(root, 'bindings-b.json'), daemonId: 'mini:testing',
      server: 'http://127.0.0.1:9/', remoteUrlFor: () => bareB, watch: () => sourceWatcher(), log: quiet,
    })
    // The old behavior: the filtered head alone.
    await managerA.pushHistorySeed('probe-prime', history.repositoryDir, history.head)
    // The seed as linked: every spec the helper orders.
    for (const spec of specs) {
      const pushed = await managerB.pushHistorySeed('probe-prime', spec.repositoryDir, spec.revision)
      assert.equal(pushed.ref, historySeedRef({ daemonId: 'mini:testing', revision: spec.revision }))
    }

    assert.equal(git(bareA, 'rev-parse', historySeedRef({ daemonId: 'mini:testing', revision: history.head })), history.head)
    assert.equal(git(bareB, 'rev-parse', historySeedRef({ daemonId: 'mini:testing', revision: history.head })), history.head)
    assert.equal(git(bareB, 'rev-parse', historySeedRef({ daemonId: 'mini:testing', revision: history.seed })), history.seed)
    assert.throws(
      () => git(bareA, 'cat-file', '-e', history.seed),
      'the filtered head rewrote its SHAs, so it is useless as a negotiation base for the unfiltered proposal',
    )

    // The settle the link runs next: a branch commit on the worktree HEAD, and
    // a revision parented on it the way filteredProjectCommit parents every
    // revision on its branch commit.
    git(sourceDir, 'commit', '-q', '--allow-empty', '-m', 'tlda settled edit cluster')
    const settled = git(sourceDir, 'rev-parse', 'HEAD')
    const revision = git(sourceDir, 'commit-tree', 'HEAD^{tree}', '-p', settled, '-m', 'tlda project revision')
    git(sourceDir, 'merge-base', '--is-ancestor', history.seed, revision)
    assert.equal(git(sourceDir, 'rev-list', '--count', revision, `^${history.seed}`), '2')
    assert.equal(git(sourceDir, 'rev-list', '--count', revision), '8')
  } finally {
    await managerA?.closeAll().catch(() => {})
    await managerB?.closeAll().catch(() => {})
    await history?.cleanup?.().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})
