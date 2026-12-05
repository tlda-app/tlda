// update-checkout.sh against real git repositories: an origin, and a shallow
// clone of it standing in for the cached checkout the setup script made.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const SCRIPT = join(import.meta.dirname, 'update-checkout.sh')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim()

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-update-checkout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const origin = join(dir, 'origin')
  const tools = join(origin, 'scripts', 'claude-cloud-worker')
  mkdirSync(tools, { recursive: true })
  git(origin, 'init', '-q', '-b', 'main')
  copyFileSync(SCRIPT, join(tools, 'update-checkout.sh'))
  // Stands in for the real install: records that it ran, in the checkout.
  writeFileSync(join(tools, 'install-deps.sh'), 'touch "$1/deps-installed"\n')
  writeFileSync(join(origin, 'package-lock.json'), '{"v":1}\n')
  writeFileSync(join(origin, 'README'), 'one\n')
  git(origin, 'add', '-A'); git(origin, 'commit', '-q', '-m', 'one')
  const checkout = join(dir, 'tlda')
  git(dir, 'clone', '-q', '--depth', '1', `file://${origin}`, checkout)
  const commit = (file, text, message) => { writeFileSync(join(origin, file), text); git(origin, 'commit', '-qam', message); return git(origin, 'rev-parse', 'HEAD') }
  const run = () => execFileSync('bash', [join(checkout, 'scripts/claude-cloud-worker/update-checkout.sh'), checkout], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
  return { origin, checkout, commit, run, head: () => git(checkout, 'rev-parse', 'HEAD') }
}

test('a checkout already at origin main says so and changes nothing', t => {
  const f = fixture(t)
  const before = f.head()
  assert.match(f.run(), new RegExp(`^tlda checkout: ${before.slice(0, 9)}, current with origin main at`))
  assert.equal(f.head(), before)
})

test('a newer origin main is checked out; dependencies are reinstalled only when the lockfile changed', t => {
  const f = fixture(t)
  const before = f.head()
  const readme = f.commit('README', 'two\n', 'two')
  assert.match(f.run(), new RegExp(`^tlda checkout: updated ${before.slice(0, 9)} to origin main ${readme.slice(0, 9)} at \\S+\\n$`))
  assert.equal(f.head(), readme)
  assert.equal(readFileSync(join(f.checkout, 'README'), 'utf8'), 'two\n')
  assert.equal(existsSync(join(f.checkout, 'deps-installed')), false)
  const lock = f.commit('package-lock.json', '{"v":2}\n', 'lock')
  assert.match(f.run(), new RegExp(`updated ${readme.slice(0, 9)} to origin main ${lock.slice(0, 9)} .*package-lock.json changed, dependencies reinstalled`))
  assert.equal(existsSync(join(f.checkout, 'deps-installed')), true)
})

test('a failed fetch keeps the checkout and says what still runs', t => {
  const f = fixture(t)
  const before = f.head()
  rmSync(f.origin, { recursive: true, force: true })
  const out = f.run()
  assert.match(out, new RegExp(`^tlda checkout: fetching origin main failed at \\S+ \\(.+\\); still running ${before.slice(0, 9)}\\n$`))
  assert.equal(f.head(), before)
})

test('a failed dependency install is reported, and the update stays', t => {
  const f = fixture(t)
  writeFileSync(join(f.origin, 'scripts/claude-cloud-worker/install-deps.sh'), 'echo "npm error E403" >&2; exit 1\n')
  const lock = f.commit('package-lock.json', '{"v":2}\n', 'lock and a failing install')
  assert.match(f.run(), /reinstalling dependencies failed \(npm error E403\), so the installed ones are from [0-9a-f]{9}/)
  assert.equal(f.head(), lock)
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
