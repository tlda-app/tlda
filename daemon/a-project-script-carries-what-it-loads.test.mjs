// Scripts the project's settings run travel with the build, and so do the files
// those scripts load. `_quarto.yml` names `node bin/check-macros.mjs`; that hook
// imports `./qty-sites.mjs`. The build renders from the synced build tree, so a
// helper left behind fails the pre-render there while it passes in the checkout.
//
// TLDA_SYNC_TEST_MODULE selects another implementation for a counterfactual run.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'

const { createGitProjectSync } = await import(process.env.TLDA_SYNC_TEST_MODULE || './git-project-sync.mjs')
const execFile = promisify(execFileCb)
async function git(cwd, args) { return execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 }) }

test('a module a pre-render hook imports is watched and enters the build tree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-script-loads-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Script closure test'])
  await git(checkout, ['config', 'user.email', 'scripts@example.test'])
  mkdirSync(join(checkout, 'bin'))
  writeFileSync(join(checkout, 'deck.qmd'), '# Deck\n')
  writeFileSync(join(checkout, '_quarto.yml'), 'project:\n  type: default\n  pre-render:\n    - node bin/check-macros.mjs --book\n')
  writeFileSync(join(checkout, 'bin/check-macros.mjs'), "import { maskCode } from './qty-sites.mjs'\n")
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'project config and hook'])
  await git(checkout, ['checkout', '-b', 'tlda/deck'])
  // The helper the hook imports, not yet tracked; and unrelated untracked work.
  writeFileSync(join(checkout, 'bin/qty-sites.mjs'), 'export const maskCode = s => s\n')
  writeFileSync(join(checkout, 'bin/scratch.mjs'), 'unrelated\n')
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'deck', daemonId: 'test', bindingId: 'deck', remote, documentRoots: ['deck.qmd'] })

  const watched = await sync.watchedMembers()
  assert.ok(watched.includes('bin/check-macros.mjs'), 'the hook the config names is watched')
  assert.ok(watched.includes('bin/qty-sites.mjs'), `the module the hook imports is watched; watched: ${watched.join(', ')}`)
  assert.ok(!watched.includes('bin/scratch.mjs'))

  const settled = await sync.editClusterSettled()
  assert.equal(settled.status, 'SubmittedToBuildQueue')
  const buildTree = parseBuildTreeTrailer((await git(remote, ['show', '-s', '--format=%B', settled.revision])).stdout)
  assert.ok(buildTree)
  assert.equal((await git(remote, ['show', `${buildTree}:bin/qty-sites.mjs`])).stdout, 'export const maskCode = s => s\n')
  const files = (await git(remote, ['ls-tree', '-r', '--name-only', buildTree])).stdout
  assert.doesNotMatch(files, /bin\/scratch\.mjs/)

  // An edit to the helper alone, which the watcher reports because the helper is
  // watched, reaches the next build tree.
  writeFileSync(join(checkout, 'bin/qty-sites.mjs'), 'export const maskCode = s => s.trim()\n')
  const next = await sync.editClusterSettled()
  const nextTree = parseBuildTreeTrailer((await git(remote, ['show', '-s', '--format=%B', next.revision])).stdout)
  assert.equal((await git(remote, ['show', `${nextTree}:bin/qty-sites.mjs`])).stdout, 'export const maskCode = s => s.trim()\n')
})
