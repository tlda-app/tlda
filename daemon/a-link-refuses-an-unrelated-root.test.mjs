// A checkout with no commits starts its project branch from the project's head
// on the server. When that checkout already carries history of its own (it
// fetched a collaborator's Overleaf remote, or an origin) and the server's head
// shares none of it, that start puts tlda/<project> on an unrelated root that
// nothing later joins by itself: effect-variance, 2026-11-26, "branch: Created
// from refs/tlda/fetched/effect-variance" over an Overleaf origin. The link is
// refused, says what it found, and creates nothing.
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })).stdout.trim()
const quiet = { info() {}, warn() {}, error() {} }

async function repo(dir, files) {
  await git(dir, ['init', '-q', '-b', 'main', '.'])
  await git(dir, ['config', 'user.name', 'fixture'])
  await git(dir, ['config', 'user.email', 'fixture@example.test'])
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text)
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-qm', 'base'])
  return git(dir, ['rev-parse', 'HEAD'])
}

async function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-unrelated-root-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const make = async name => { const dir = join(root, name); await execFile('mkdir', ['-p', dir]); return dir }
  // The project as registered on the server, from its own fresh root.
  const registered = await make('registered')
  const serverHead = await repo(registered, { 'paper.tex': 'Registered copy.\n' })
  const server = join(root, 'server.git')
  await git(root, ['init', '-q', '--bare', server])
  await git(registered, ['push', '-q', server, `${serverHead}:refs/tlda/source/paper`])
  // A collaborator's repository, with history of its own.
  const overleaf = await make('overleaf')
  await repo(overleaf, { 'paper.tex': 'Collaborator copy.\n' })
  return { root, make, server, serverHead, registered, overleaf }
}

const link = (checkout, server) => createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'd', bindingId: 'paper', remote: server, documentRoots: ['paper.tex'], log: quiet }).standOnWorkBranch()
const branchExists = async (checkout, branch) => { try { await git(checkout, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]); return true } catch { return false } }

test('a checkout with unrelated history of its own refuses the server root, and creates nothing', async t => {
  const { make, server, serverHead, overleaf } = await world(t)
  const checkout = await make('checkout')
  await git(checkout, ['init', '-q', '-b', 'main', '.'])
  await git(checkout, ['remote', 'add', 'origin', overleaf])
  await git(checkout, ['fetch', '-q', 'origin'])
  const result = await link(checkout, server)
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.status, 'unrelated-root')
  assert.match(result.reason, new RegExp(`^paper: its history on the server \\(${serverHead.slice(0, 7)}\\) shares no commit with this repository's branches \\(origin/main\\)\\. .*nothing was created\\. Joining the two histories is a merge to decide, not a link step\\.$`))
  assert.equal(await branchExists(checkout, 'tlda/paper'), false, 'no project branch on the unrelated root')
})

test('a truly empty checkout still starts from the project head on the server', async t => {
  const { make, server, serverHead } = await world(t)
  const checkout = await make('empty')
  await git(checkout, ['init', '-q', '-b', 'main', '.'])
  const result = await link(checkout, server)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await git(checkout, ['rev-parse', 'refs/heads/tlda/paper']), serverHead)
})

test('a checkout whose fetched history shares the server root links as before', async t => {
  const { make, server, serverHead, registered } = await world(t)
  const checkout = await make('related')
  await git(checkout, ['init', '-q', '-b', 'main', '.'])
  await git(checkout, ['remote', 'add', 'origin', registered])
  await git(checkout, ['fetch', '-q', 'origin'])
  const result = await link(checkout, server)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await git(checkout, ['rev-parse', 'refs/heads/tlda/paper']), serverHead)
})
