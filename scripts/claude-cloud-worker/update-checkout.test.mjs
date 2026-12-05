// update-checkout.sh and install-deps.sh against real git repositories: an
// origin, and a shallow clone of it standing in for the cached checkout the
// setup script made. npm and npx are stand-ins: `npm ci` empties node_modules,
// as the real one does, then installs one package or fails on request. A
// worker that requires that package says whether the checkout can start.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const TOOLS = import.meta.dirname
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
// The one field install-deps.sh reads, plus a version that tells revisions apart.
const lockfile = v => JSON.stringify({ v, packages: { 'node_modules/@tldraw/editor': { resolved: 'git+ssh://git@github.com/example/fork.git#abc' } } }) + '\n'
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim()

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-update-checkout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const failFlag = join(dir, 'npm-fails')
  const calls = join(dir, 'npm-ci-calls')
  writeFileSync(join(bin, 'npm'), [
    '#!/bin/sh',
    'case "$1" in',
    `  ci) echo ci >> "${calls}"; rm -rf node_modules; if [ -e "${failFlag}" ]; then echo "npm error code E403" >&2; exit 1; fi`,
    "      mkdir -p node_modules/dep && echo 'module.exports = 1' > node_modules/dep/index.js ;;",
    'esac',
    'exit 0',
  ].join('\n'), { mode: 0o755 })
  writeFileSync(join(bin, 'npx'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const origin = join(dir, 'origin')
  const tools = join(origin, 'scripts', 'claude-cloud-worker')
  mkdirSync(tools, { recursive: true })
  git(origin, 'init', '-q', '-b', 'main')
  for (const file of ['update-checkout.sh', 'install-deps.sh']) copyFileSync(join(TOOLS, file), join(tools, file))
  writeFileSync(join(origin, 'package-lock.json'), lockfile(1))
  writeFileSync(join(origin, 'worker.cjs'), "require('dep')\n")
  writeFileSync(join(origin, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(origin, 'README'), 'one\n')
  git(origin, 'add', '-A'); git(origin, 'commit', '-q', '-m', 'one')
  const checkout = join(dir, 'tlda')
  git(dir, 'clone', '-q', '--depth', '1', `file://${origin}`, checkout)
  const env = { ...gitEnv, PATH: `${bin}:${process.env.PATH}` }
  // What the setup script does once, when the environment's cache is built.
  execFileSync('bash', [join(checkout, 'scripts/claude-cloud-worker/install-deps.sh'), checkout], { env })
  return {
    origin, checkout,
    commit: (file, text, message) => { writeFileSync(join(origin, file), text); git(origin, 'add', '-A'); git(origin, 'commit', '-qm', message); return git(origin, 'rev-parse', 'HEAD') },
    run: () => execFileSync('bash', [join(checkout, 'scripts/claude-cloud-worker/update-checkout.sh'), checkout], { encoding: 'utf8', env }),
    head: () => git(checkout, 'rev-parse', 'HEAD'),
    installs: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0,
    npmFails: fails => fails ? writeFileSync(failFlag, '') : rmSync(failFlag, { force: true }),
    workerStarts: () => spawnSync(process.execPath, ['worker.cjs'], { cwd: checkout }).status === 0,
  }
}

test('a checkout already at origin main, with its dependencies installed, changes nothing', t => {
  const f = fixture(t)
  const before = f.head()
  assert.equal(f.installs(), 1)
  assert.match(f.run(), new RegExp(`^tlda checkout: ${before.slice(0, 9)}, current with origin main at \\S+\\n$`))
  assert.equal(f.head(), before)
  assert.equal(f.installs(), 1, 'no reinstall')
  assert.ok(f.workerStarts())
})

test('a newer origin main is checked out; dependencies are reinstalled only when the lockfile changed', t => {
  const f = fixture(t)
  const before = f.head()
  const readme = f.commit('README', 'two\n', 'two')
  assert.match(f.run(), new RegExp(`^tlda checkout: updated ${before.slice(0, 9)} to origin main ${readme.slice(0, 9)} at \\S+\\n$`))
  assert.equal(f.head(), readme)
  assert.equal(f.installs(), 1, 'same lockfile: no reinstall')
  const lock = f.commit('package-lock.json', lockfile(2), 'lock')
  assert.match(f.run(), new RegExp(`updated ${readme.slice(0, 9)} to origin main ${lock.slice(0, 9)} at \\S+; dependencies installed for ${lock.slice(0, 9)}\\n$`))
  assert.equal(f.installs(), 2)
  assert.ok(f.workerStarts())
})

test('a failed install is retried at the next start, though the checkout no longer moves', t => {
  const f = fixture(t)
  const lock = f.commit('package-lock.json', lockfile(2), 'lock')
  f.npmFails(true)
  const first = f.run()
  assert.match(first, new RegExp(`updated \\S+ to origin main ${lock.slice(0, 9)} at \\S+; installing its dependencies failed \\(npm error code E403\\): they are not verified for ${lock.slice(0, 9)} and the tlda MCP server may not start; the next session installs again\\n$`))
  assert.doesNotMatch(first, /intact|installed ones are from/)
  assert.equal(f.head(), lock)
  assert.equal(f.workerStarts(), false, 'npm ci emptied node_modules before it failed')
  // The next session: origin has not moved, so only the marker can say the
  // dependencies are not installed for this lockfile.
  f.npmFails(false)
  assert.match(f.run(), new RegExp(`^tlda checkout: ${lock.slice(0, 9)}, current with origin main at \\S+; dependencies installed for ${lock.slice(0, 9)}\\n$`))
  assert.ok(f.workerStarts())
  // And the one after that has nothing to do.
  const installs = f.installs()
  assert.match(f.run(), new RegExp(`^tlda checkout: ${lock.slice(0, 9)}, current with origin main at \\S+\\n$`))
  assert.equal(f.installs(), installs)
})

test('a failed fetch keeps the checkout, says what still runs, and still repairs dependencies', t => {
  const f = fixture(t)
  const before = f.head()
  rmSync(join(f.checkout, 'node_modules'), { recursive: true, force: true })
  rmSync(f.origin, { recursive: true, force: true })
  assert.match(f.run(), new RegExp(`^tlda checkout: fetching origin main failed at \\S+ \\(.+\\); still running ${before.slice(0, 9)}; dependencies installed for ${before.slice(0, 9)}\\n$`))
  assert.equal(f.head(), before)
  assert.ok(f.workerStarts())
})

test('an update that rewrites this script while it runs still completes', t => {
  const f = fixture(t)
  const before = f.head()
  const path = join(f.origin, 'scripts/claude-cloud-worker/update-checkout.sh')
  // Every byte of the file shifts. git replaces the file rather than writing
  // into it, so the running copy is unaffected; this holds that in place.
  const rewritten = f.commit('scripts/claude-cloud-worker/update-checkout.sh', '#' + ' padding'.repeat(4000) + '\n' + readFileSync(path, 'utf8'), 'rewrite')
  assert.match(f.run(), new RegExp(`^tlda checkout: updated ${before.slice(0, 9)} to origin main ${rewritten.slice(0, 9)} at \\S+\\n$`))
  assert.equal(f.head(), rewritten)
})
