import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pathPatternMatcher, buildSeatbeltProfile } from '../bin/fence-seatbelt.mjs'
import { fenceSettings } from './fence.mjs'
import { resolveLeasePolicy } from './permissions.mjs'
import { withDaemonModelAliases } from './permission-ledger.mjs'
import { intersectPermissionSets, permissionSetLte } from '../server/lib/permission-grants.mjs'

// Grant-carried PEM read exception: one exact agent-credential literal named by
// the seat's own grant (daemon profile read.except) re-allowed after every
// secrets deny. The **/*.pem deny matches every PEM including the credential,
// so without the exception the grant cannot read it; with it, only that exact
// file opens. Globs are refused rather than widened, and an operand that names
// no exception kills them all at intersection, so no seat self-grants by asking.

const here = path.dirname(fileURLToPath(import.meta.url))
const seatbelt = path.join(here, '..', 'bin', 'fence-seatbelt.mjs')
// Nonpersonal placeholders per AGENTS.md: the mechanism (exact-literal
// exception under a **/*.pem deny) does not depend on whose home it is.
// The actual private deployment config grants the real operator path.
const PEM = '/Users/example/.config/tlda/credentials/github/classroom-agents.pem'
const SIBLING_PEM = '/Users/example/.config/tlda/credentials/github/tlda-sandbox.pem'

function regexOf(pattern) {
  const matcher = pathPatternMatcher(pattern)
  const m = matcher.match(/^\(regex #"(.*)"\)$/)
  assert.ok(m, `expected a regex matcher for ${pattern}, got: ${matcher}`)
  return m[1]
}

function testSettings(readExceptions = [PEM]) {
  return {
    filesystem: {
      allowWrite: ['/'],
      denyRead: ['**/.env', '**/*.pem'],
      denyWrite: ['**/*.pem'],
      readExceptions,
    },
  }
}

test('enforcing **/*.pem deny matches the credential path (why the exception exists)', () => {
  const re = new RegExp(regexOf('**/*.pem'))
  assert.ok(re.test(PEM), `enforcing deny must match ${PEM}`)
  assert.ok(re.test(SIBLING_PEM), `enforcing deny must match ${SIBLING_PEM}`)
})

test('emitted profile re-allows the exact literal after every deny', () => {
  const profile = buildSeatbeltProfile(testSettings())
  assert.ok(profile.includes(`(literal "${PEM}")`), `profile carries no literal re-allow:\n${profile}`)
  const allowIdx = profile.lastIndexOf('(allow file-read*')
  assert.ok(allowIdx >= 0, `profile carries no exception re-allow:\n${profile}`)
  const lastDeny = Math.max(profile.lastIndexOf('(deny file-read*'), profile.lastIndexOf('(deny file-write*'))
  assert.ok(lastDeny >= 0 && allowIdx > lastDeny, `re-allow must sort after every deny:\n${profile}`)
})

test('exception re-allow is reads-only', () => {
  const profile = buildSeatbeltProfile(testSettings())
  const lines = profile.split('\n').filter((l) => l.startsWith('(allow file-read*') && l.includes(PEM))
  assert.equal(lines.length, 1, `expected one exception line:\n${profile}`)
  assert.ok(!lines[0].includes('file-write'), `re-allow must not permit writes: ${lines[0]}`)
})

test('exception globs are refused, not widened', () => {
  for (const pattern of ['~/.config/tlda/credentials/github/*.pem', '**/*.pem', '/tmp/*.pem']) {
    assert.throws(
      () => buildSeatbeltProfile(testSettings([pattern])),
      /exact path, not a pattern/,
      `glob exception must throw: ${pattern}`,
    )
  }
})

test('relative exceptions are refused', () => {
  assert.throws(
    () => buildSeatbeltProfile(testSettings(['credentials/github/classroom-agents.pem'])),
    /must be absolute/,
    'relative exception must throw',
  )
})

test('seat without the exception keeps the PEM denied', () => {
  const profile = buildSeatbeltProfile(testSettings([]))
  assert.ok(!profile.includes(PEM), `non-grant seat must not re-allow the PEM:\n${profile}`)
  assert.ok(profile.includes('deny file-read*'), `profile lost the read deny:\n${profile}`)
  const re = new RegExp(regexOf('**/*.pem'))
  assert.ok(re.test(PEM), 'PEM must still match the deny')
  assert.ok(re.test(SIBLING_PEM), 'sibling PEM must still match the deny')
})

test('lease resolution threads readExceptions into policy and settings', () => {
  const permissionSet = {
    type: 'permission-set',
    name: 'test-publisher',
    operations: {
      read: { allow: ['/tmp/probe-allow'], deny: ['**/*.pem'] },
      write: { allow: ['/tmp/probe-allow'], deny: ['**/*.pem'] },
      spawn: { allow: [], deny: [] },
    },
    rules: [],
    readExceptions: [PEM],
  }
  const policy = resolveLeasePolicy({
    permissionGrant: 'test-publisher',
    permissionSet,
    harness: 'probe',
    model: 'probe',
    cwd: '/tmp/probe-allow',
  })
  assert.deepEqual(policy.leasePolicy.read_exceptions, [PEM])
  const settings = fenceSettings(policy.leasePolicy, {})
  assert.deepEqual(settings.filesystem.readExceptions, [PEM])
  const profile = buildSeatbeltProfile(settings)
  assert.ok(profile.includes(`(literal "${PEM}")`), `threaded settings must render the literal:\n${profile}`)
})

test('lease without exceptions threads none', () => {
  const permissionSet = {
    type: 'permission-set',
    name: 'app-dev',
    operations: {
      read: { allow: ['/tmp/probe-allow'], deny: ['**/*.pem'] },
      write: { allow: ['/tmp/probe-allow'], deny: ['**/*.pem'] },
      spawn: { allow: [], deny: [] },
    },
    rules: [],
  }
  const policy = resolveLeasePolicy({
    permissionGrant: 'app-dev',
    permissionSet,
    harness: 'probe',
    model: 'probe',
    cwd: '/tmp/probe-allow',
  })
  assert.deepEqual(policy.leasePolicy.read_exceptions, [])
  const settings = fenceSettings(policy.leasePolicy, {})
  assert.deepEqual(settings.filesystem.readExceptions, [])
})

test('intersection drops exceptions no operand names', () => {
  const base = {
    type: 'permission-set',
    name: 'base',
    operations: {
      read: { allow: ['/**'], deny: ['**/*.pem'] },
      write: { allow: ['/**'], deny: ['**/*.pem'] },
      spawn: { allow: [], deny: [] },
    },
    rules: [],
  }
  const carrying = { ...base, name: 'carrying', readExceptions: [PEM] }
  const bare = { ...base, name: 'bare', readExceptions: [] }
  const kept = intersectPermissionSets([carrying, { ...carrying, name: 'carrying2' }])
  assert.deepEqual(kept.readExceptions, [PEM], 'unanimous exception must survive')
  const killed = intersectPermissionSets([carrying, bare])
  assert.deepEqual(killed.readExceptions, [], 'one bare operand must kill the exception')
  assert.ok(killed.operations.read.deny.includes('**/*.pem'), 'denies union across the kill')
})

test('narrower check treats exceptions as capability', () => {
  const without = { operations: { read: { allow: ['/**'], deny: [] } }, readExceptions: [] }
  const withPem = { operations: { read: { allow: ['/**'], deny: [] } }, readExceptions: [PEM] }
  assert.equal(permissionSetLte(without, withPem), true)
  assert.equal(permissionSetLte(withPem, without), false, 'exception holder is not narrower')
})

test('daemon profile read.except compiles region refs to readExceptions', () => {
  const config = withDaemonModelAliases({}, {
    regions: {
      machine: ['/**'],
      secrets: ['**/*.pem'],
      'github-app-test-key': ['~/.config/tlda/credentials/github/classroom-agents.pem'],
    },
    profiles: {
      'test-publisher': {
        read: { allow: ['machine'], deny: ['secrets'], except: ['github-app-test-key'] },
        write: { allow: ['machine'], deny: ['secrets'] },
      },
      'app-dev': {
        read: { allow: ['machine'], deny: ['secrets'] },
        write: { allow: ['machine'], deny: ['secrets'] },
      },
    },
  })
  const narrowed = config.permissionProfiles['test-publisher']
  assert.deepEqual(narrowed.readExceptions, ['~/.config/tlda/credentials/github/classroom-agents.pem'])
  assert.deepEqual(config.permissionProfiles['app-dev'].readExceptions, [])
})

test('daemon profile write.except is a config error', () => {
  assert.throws(
    () => withDaemonModelAliases({}, {
      regions: { 'github-app-test-key': ['~/.config/tlda/credentials/github/classroom-agents.pem'] },
      profiles: {
        bad: {
          read: { allow: [], deny: [] },
          write: { allow: [], deny: [], except: ['github-app-test-key'] },
        },
      },
    }),
    /write\.except is not supported/,
    'write.except must throw',
  )
})

function sandboxUsable() {
  // Same preflight as the sibling secrets tests: sandbox-exec cannot apply
  // profiles from some agent contexts, so skip instead of lying.
  try {
    const out = execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], { encoding: 'utf8', timeout: 10000 })
    return out.trim() === 'ok'
  } catch {
    return false
  }
}

test('live: excepted .pem readable while sibling .pem and .env stay denied', {
  skip: process.platform !== 'darwin' || !sandboxUsable(),
}, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seatbelt-pem-except-')))
  try {
    const target = path.join(root, 'key.pem')
    const sibling = path.join(root, 'sibling.pem')
    const envFile = path.join(root, 'sub.env', '.env')
    fs.mkdirSync(path.join(root, 'sub.env'), { recursive: true })
    fs.writeFileSync(target, 'CANARY-PEM-EXCEPT-TARGET\n')
    fs.writeFileSync(sibling, 'CANARY-PEM-EXCEPT-SIBLING\n')
    fs.writeFileSync(envFile, 'CANARY-PEM-EXCEPT-ENV\n')
    const settingsFile = path.join(root, 'settings.json')
    fs.writeFileSync(settingsFile, JSON.stringify({
      filesystem: {
        allowWrite: ['/'],
        denyRead: ['**/.env', '**/*.pem'],
        denyWrite: ['**/*.pem'],
        readExceptions: [target],
      },
    }))
    // Sanity: the profile under test carries the deny and the exception.
    const profile = buildSeatbeltProfile(JSON.parse(fs.readFileSync(settingsFile, 'utf8')))
    assert.ok(profile.includes('deny file-read*'), 'profile must carry the read deny')
    assert.ok(profile.includes(`(literal "${target}")`), 'profile must carry the literal')
    const run = (cmd) => {
      try {
        return { failed: false, output: execFileSync(process.execPath, [seatbelt, '--settings', settingsFile, '--', ...cmd], { encoding: 'utf8', timeout: 15000 }) }
      } catch (err) {
        return { failed: true, output: String(err.stdout || '') + String(err.stderr || '') }
      }
    }
    const allowed = run(['/bin/cat', target])
    assert.ok(!allowed.failed && allowed.output.includes('CANARY-PEM-EXCEPT-TARGET'), `excepted .pem unreadable:\n${allowed.output}`)
    const deniedSibling = run(['/bin/cat', sibling])
    assert.ok(deniedSibling.failed || !deniedSibling.output.includes('CANARY-PEM-EXCEPT-SIBLING'), `sibling .pem leaked:\n${deniedSibling.output}`)
    const deniedEnv = run(['/bin/cat', envFile])
    assert.ok(deniedEnv.failed || !deniedEnv.output.includes('CANARY-PEM-EXCEPT-ENV'), `denied .env leaked:\n${deniedEnv.output}`)
    const evil = path.join(root, 'planted.pem')
    run(['/bin/sh', '-c', `echo planted > ${evil}`])
    assert.ok(!fs.existsSync(evil), 'denied .pem write landed inside the sandbox')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
