/**
 * **A link names the server its daemon serves, or nothing is pushed.**
 *
 * `--server` moves the CLI's HTTP calls and the seed push. The pushed history is
 * adopted by asking the daemon's own server, so a daemon serving one server
 * cannot complete a link to another. `tlda classroom setup --server <sandbox>`
 * run against the `testing` daemon rendered for 42 minutes, created the project
 * on the sandbox, pushed history to it, and then failed with `Project
 * "<name>" not found` from the daemon's server.
 *
 * The real daemon, booted sandboxed over an unroutable server, refuses at its
 * first look at the request — which is also the `preflightOnly` call `project
 * link` and `classroom setup` make before they create or render anything.
 *
 * `classroom setup` asks before it renders, so the second test runs the CLI
 * against a homework root that does not exist: on a branch without the early
 * ask the command dies on the missing root instead of the server mismatch.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'
import { callLocalDaemonRpc } from '../shared/local-daemon-rpc.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DAEMON_SERVER = 'http://127.0.0.1:9'
const OTHER_SERVER = 'http://127.0.0.1:19'

async function withDaemon(run, daemonServer = DAEMON_SERVER) {
  const dir = mkdtempSync(join(tmpdir(), 'link-target-'))
  mkdirSync(join(dir, 'projects'), { recursive: true })
  writeFileSync(join(dir, 'server.yaml'), '')
  writeFileSync(join(dir, 'daemon.yaml'), [
    'machineId: link-target-test',
    'statusScanSeconds: 60',
    `tmuxSocket: link-target-${process.pid}`,
    'environments:',
    '  default: test',
    '  values:',
    '    test:',
    `      database: ${daemonServer}`,
    `      store: ${daemonServer}`,
    '      licenseKey: ""',
  ].join('\n'))
  const child = spawn(process.execPath, ['bin/fleet-daemon.mjs'], {
    cwd: ROOT,
    env: { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'test', PROJECTS_DIR: join(dir, 'projects') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  try {
    const deadline = Date.now() + 30_000
    while (!log.includes('local lifecycle rpc listening on')) {
      assert.equal(child.exitCode, null, `daemon exited:\n${log.slice(-2000)}`)
      assert.ok(Date.now() < deadline, `daemon never listened:\n${log.slice(-2000)}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await run({ dir, socketPath: daemonLifecycleSocketPath(dir, 'test') })
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => { if (child.exitCode !== null) resolve(); else child.on('exit', resolve) })
    rmSync(dir, { recursive: true, force: true })
  }
}

const preflight = (socketPath, server) => callLocalDaemonRpc('project-source-link', {
  project: 'hw-source', sourceDir: join(tmpdir(), 'link-target-unused'), preflightOnly: true, server,
}, { socketPath })

test('a link naming another server than its daemon serves is refused before anything is pushed', async () => {
  await withDaemon(async ({ socketPath }) => {
    await assert.rejects(preflight(socketPath, OTHER_SERVER), error => {
      assert.match(error.message, /hw-source was not linked and nothing was pushed/)
      assert.ok(error.message.includes(OTHER_SERVER), `names the server the command named: ${error.message}`)
      assert.ok(error.message.includes(DAEMON_SERVER), `names the server the daemon serves: ${error.message}`)
      assert.match(error.message, /not currently supported/)
      assert.match(error.message, /set TLDA_ENV and TLDA_CONFIG_DIR/)
      assert.match(error.message, /environment test, machine \S+, socket \S+fleet-daemon\.test\.sock\) serves http:\/\/127\.0\.0\.1:9/)
      return true
    })
  })
})

test('CONTROL: the daemon\'s own server, spelled differently, or no server at all, is not refused', async () => {
  await withDaemon(async ({ socketPath }) => {
    for (const server of [null, 'http://example.test', 'http://example.test/', 'HTTP://EXAMPLE.test', 'http://example.test:80', 'http://example.test:80/']) {
      const result = await preflight(socketPath, server)
      assert.equal(result.linked, false, `server ${server}`)
    }
  }, 'http://example.test')
  await withDaemon(async ({ socketPath }) => {
    for (const server of ['https://example.test', 'https://example.test:443', 'https://Example.Test/']) {
      const result = await preflight(socketPath, server)
      assert.equal(result.linked, false, `server ${server}`)
    }
  }, 'https://example.test')
})

test('a refused link pushes nothing and binds nothing', async () => {
  await withDaemon(async ({ dir, socketPath }) => {
    const checkout = join(dir, 'checkout')
    mkdirSync(checkout)
    writeFileSync(join(checkout, 'main.md'), '# x\n')
    const git = (...args) => spawnSync('git', args, { cwd: checkout, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } })
    git('init', '-b', 'main'); git('add', '-A'); git('commit', '-m', 'x')
    // A full link, not a preflight: it carries project metadata, so on main it
    // goes on to push the seed (and fails at the unroutable server instead).
    await assert.rejects(callLocalDaemonRpc('project-source-link', {
      project: 'hw-source', sourceDir: checkout, projectMetadata: { name: 'hw-source', mainFile: 'main.md', format: 'markdown' }, server: OTHER_SERVER,
    }, { socketPath }), /not linked and nothing was pushed/)
    assert.equal(git('remote').stdout.trim(), '', 'no remote was configured in the checkout')
    assert.equal(git('for-each-ref', 'refs/tlda').stdout.trim(), '', 'no seed ref was made')
    const bindings = readdirSync(dir).filter(name => /source-bindings/.test(name))
    for (const name of bindings) assert.doesNotMatch(readFileSync(join(dir, name), 'utf8'), /hw-source/, `${name} holds no binding`)
  })
})

test('classroom setup asks the daemon before it renders anything', async () => {
  await withDaemon(async ({ dir }) => {
    const missingRoot = join(dir, 'no-such-homework-root')
    const result = spawnSync(process.execPath, ['cli/tlda.mjs', 'classroom', 'setup',
      '--server', OTHER_SERVER, '--course', 'c', '--course-title', 'C', '--assignment', 'a', '--assignment-title', 'A',
      '--due', '2026-12-31T23:59:00-05:00', '--homework-root', missingRoot, '--homework', 'homework/h.qmd',
      '--handout-generator', 'bin/make-handout.py', '--instructor-preferred-name', 'I', '--instructor-login', 'i',
      '--work-dir', join(dir, 'work')], {
      cwd: ROOT, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'test', TLDA_TOKEN: 'test-token' },
    })
    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.ok(output.includes('nothing was pushed') && output.includes(OTHER_SERVER) && output.includes(DAEMON_SERVER), output)
    assert.ok(!output.includes('no-such-homework-root'), `it reached the renderer's own refusal first: ${output}`)
  })
})
