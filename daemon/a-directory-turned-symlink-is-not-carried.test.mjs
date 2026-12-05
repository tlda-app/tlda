/**
 * A base path below a directory the room has turned into a symlink is not
 * carried into the revision.
 *
 * Converting a standalone project into a course item changes its layout: the
 * accepted base holds `chapters/shared/` as a real directory, and the course
 * tree holds `chapters/shared` as a symlink to `../shared`. A dependency the
 * walk reports missing at `chapters/shared/<file>` used to be "carried" from
 * the base, which put a file beneath a path the new tree holds as a symlink,
 * and `git update-index` refused the whole revision ("appears as both a file
 * and as a directory") on every settle.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })

test('a base file under a directory the room made a symlink is not carried', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-dir-to-symlink-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])

  // The accepted base: the standalone layout, a real chapters/shared/.
  mkdirSync(join(checkout, 'chapters', 'shared'), { recursive: true })
  const item = '# Item\n\n{{< include shared/shared-code.qmd >}}\n\n{{< include shared/other.qmd >}}\n'
  writeFileSync(join(checkout, 'chapters', 'item.qmd'), item)
  writeFileSync(join(checkout, 'chapters', 'shared', 'other.qmd'), 'library\n')
  writeFileSync(join(checkout, 'chapters', 'shared', 'shared-code.qmd'), 'base copy\n')
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-q', '-m', 'standalone layout'])
  const base = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/tlda/fetched/item', base])

  // The course layout: chapters/shared is a symlink to a top-level shared/
  // that holds other.qmd (included through the link, so the link is a member)
  // but not shared-code.qmd, which the walk reports missing.
  await git(checkout, ['checkout', '-q', '-b', 'tlda/item'])
  rmSync(join(checkout, 'chapters', 'shared'), { recursive: true })
  mkdirSync(join(checkout, 'shared'))
  writeFileSync(join(checkout, 'shared', 'other.qmd'), 'library\n')
  symlinkSync('../shared', join(checkout, 'chapters', 'shared'))
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-q', '-m', 'course layout'])
  assert.equal((await git(checkout, ['ls-tree', 'HEAD', '--', 'chapters/shared'])).stdout.split(/\s+/)[0], '120000', 'the fixture holds chapters/shared as a symlink')

  const logged = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'item', daemonId: 'daemon-a', bindingId: 'item', remote,
    documentRoots: ['chapters/item.qmd'],
    log: { info: line => logged.push(line), warn: line => logged.push(line), error: line => logged.push(line) },
  })
  const result = await sync.editClusterSettled()
  assert.notEqual(result?.ok, false, `the settle must not fail: ${JSON.stringify(result)}\n${logged.join('\n')}`)
  const refs = (await git(remote, ['for-each-ref', '--format=%(objectname)', 'refs/tlda/proposals/'])).stdout.split('\n').filter(Boolean)
  assert.equal(refs.length, 1, `one proposal reached the remote\n${logged.join('\n')}`)
  const paths = (await git(remote, ['ls-tree', '-r', '--name-only', refs[0]])).stdout.split('\n').filter(Boolean)
  assert.ok(paths.includes('chapters/item.qmd'), JSON.stringify(paths))
  assert.ok(paths.includes('chapters/shared'), `the link is a member, which is what made the carried file collide: ${JSON.stringify(paths)}`)
  assert.ok(!paths.includes('chapters/shared/shared-code.qmd'), `nothing is carried beneath the symlink: ${JSON.stringify(paths)}`)
})
