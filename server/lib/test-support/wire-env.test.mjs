// Wire tests do not run as the agent session that started them: see wire-env.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, relative } from 'node:path'
import { isSessionIdentityKey, scrubSessionIdentity } from './wire-env.mjs'

const repoRoot = join(import.meta.dirname, '..', '..', '..')
const helper = 'server/lib/test-support/wire-env.mjs'

// The module a test file imports first, or null when it imports nothing.
function firstImport(source) {
  const match = source.match(/^import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/m)
  return match ? match[1] : null
}

function scrubsFirst(file, source) {
  const specifier = firstImport(source)
  return !!specifier && join(dirname(file), specifier) === helper
}

test('the session identity is every tlda, fleet, harness and tmux variable, and nothing else', () => {
  for (const key of ['TLDA_ENV', 'TLDA_PERMISSION_LEASE_FILE', 'FLEET_DAEMON_KEY', 'FLEET_TMUX_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CODEX_THREAD_ID', 'TMUX', 'TMUX_PANE']) {
    assert.equal(isSessionIdentityKey(key), true, key)
  }
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'NODE_OPTIONS', 'NATS_SERVER', 'LANG']) assert.equal(isSessionIdentityKey(key), false, key)
  const env = { PATH: '/bin', TLDA_ENV: 'testing', FLEET_TMUX_SESSION: 'fleet-x', TMUX: '/tmp/t', HOME: '/h' }
  scrubSessionIdentity(env)
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h' })
})

test('importing it removes the identity from this process', () => {
  assert.deepEqual(Object.keys(process.env).filter(isSessionIdentityKey), [])
})

test('CONTROL: the check sees which module a file imports first', () => {
  const file = 'test/x-wire.test.mjs'
  assert.equal(scrubsFirst(file, `// note\nimport '../${helper}'\nimport test from 'node:test'`), true)
  assert.equal(scrubsFirst(file, `import test from 'node:test'\nimport '../${helper}'`), false)
  assert.equal(scrubsFirst(file, `import {\n  a,\n} from '../server/lib/a.mjs'\nimport '../${helper}'`), false)
  assert.equal(scrubsFirst(file, `const x = 1`), false)
})

test('every wire test imports it before anything else', () => {
  const files = execFileSync('git', ['ls-files', '*wire*.test.mjs', '*wire*.test.ts', '*wire*.test.tsx'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\n').filter(Boolean)
    // This guard's own file matches the pattern; it tests the helper, it is not a wire test.
    .filter(file => file !== 'server/lib/test-support/wire-env.test.mjs')
  assert.ok(files.length > 40, `expected the repository's wire tests, found ${files.length}`)
  const offenders = files.filter(file => !scrubsFirst(file, readFileSync(join(repoRoot, file), 'utf8')))
    .map(file => `${file}: first import is not ${relative(dirname(file), helper)}`)
  assert.deepEqual(offenders, [])
})
