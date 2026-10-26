import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { assertManagedMcpEntry, managedMcpCommand } from './managed-mcp.mjs'

const sourceRoot = fileURLToPath(new URL('..', import.meta.url))

test('a declared detached Git worktree is an accepted managed release', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-managed-git-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repository = join(root, 'repository'), release = join(root, 'release')
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '--initial-branch=main', repository)
  mkdirSync(join(repository, 'mcp-server'))
  writeFileSync(join(repository, 'package.json'), '{"name":"tlda"}')
  writeFileSync(join(repository, 'mcp-server', 'index.mjs'), '')
  git('-C', repository, 'add', 'package.json', 'mcp-server/index.mjs')
  git('-C', repository, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-m', 'Install example runtime')
  git('-C', repository, 'worktree', 'add', '--detach', release, 'HEAD')
  assert.deepEqual(managedMcpCommand({ envName: 'example', runtime: { runtimeRoot: release, declared: true } }), {
    command: process.execPath, args: [join(release, 'mcp-server', 'index.mjs')],
  })
  assert.throws(() => managedMcpCommand({ envName: 'example', runtime: { runtimeRoot: release, declared: false } }), /source checkout/)
})

test('source checkout is refused with the actual path even when declared', () => {
  for (const declared of [false, true]) {
    assert.throws(() => managedMcpCommand({ envName: 'example', runtime: { runtimeRoot: sourceRoot, declared } }), error => error.message.includes(sourceRoot) && error.message.includes('source checkout'))
  }
})

test('an installed package and its symlink resolve successfully; another MCP path is refused', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-installed-mcp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const installed = join(root, 'installed')
  mkdirSync(join(installed, 'mcp-server'), { recursive: true })
  writeFileSync(join(installed, 'package.json'), '{"name":"tlda"}')
  writeFileSync(join(installed, 'mcp-server', 'index.mjs'), '')
  const current = join(root, 'current'); symlinkSync(installed, current)
  const expected = managedMcpCommand({ envName: 'example', runtime: { runtimeRoot: current, declared: false } })
  assertManagedMcpEntry({ ...expected, args: [join(installed, 'mcp-server', 'index.mjs')] }, expected, 'example config')
  assert.throws(() => assertManagedMcpEntry({ ...expected, args: [join(sourceRoot, 'mcp-server', 'index.mjs')] }, expected, 'example config'), /Refusing.*example config.*expected/s)
  unlinkSync(join(installed, 'mcp-server', 'index.mjs'))
  symlinkSync(join(sourceRoot, 'mcp-server', 'index.mjs'), join(installed, 'mcp-server', 'index.mjs'))
  assert.throws(() => managedMcpCommand({ envName: 'example', runtime: { runtimeRoot: current, declared: true } }), /resolves to.*outside/s)
})
