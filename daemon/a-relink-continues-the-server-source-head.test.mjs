/**
 * **A relink can continue the server's accepted source head without adopting
 * history.**
 *
 * A relink of a project that already has version history on its server had no
 * supported path. Adoption refuses any shadow history it does not already
 * hold, and `acceptContainedServerHistory` needs every `/history/shadow`
 * version to be an ancestor of the link head. Those versions are build
 * snapshots plus whatever the project was seeded with, never source revisions:
 * a book item seeded with its whole course repository holds 1,199 of them, none
 * in the checkout. Linking with no roots got past both and bound the item with
 * no roots, so its next revision carried every document in the course.
 *
 * `continueServerSourceHead` asks the question the first settle depends on:
 * does the link head descend from the server's accepted source head? The
 * publish gate already requires that ancestry. The real daemon is booted over
 * a stub server that answers `source-head` and records every other request,
 * so a link that passes the audit is seen to push no seed and ask for no
 * adoption. It then stops at binding registration, which needs a daemon
 * socket the stub does not serve.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'
import { callLocalDaemonRpc } from '../shared/local-daemon-rpc.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PROJECT = 'chapter'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

// The damaged shape: a full tree, a filtered revision commit the server
// accepted, and the forward commit that restores the full tree on top of it.
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), 'relink-source-head-'))
  git(dir, ['init', '-q', '-b', 'main', '.'])
  git(dir, ['config', 'user.email', 'test@example.test'])
  git(dir, ['config', 'user.name', 'test'])
  mkdirSync(join(dir, '_extensions', 'book'), { recursive: true })
  writeFileSync(join(dir, '_extensions', 'book', '_extension.yml'), 'title: book\n')
  writeFileSync(join(dir, 'chapter.qmd'), '# Chapter\n')
  writeFileSync(join(dir, 'other.qmd'), '# Other\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'full tree'])
  git(dir, ['rm', '-rq', '_extensions', 'other.qmd'])
  git(dir, ['commit', '-qm', 'tlda project revision'])
  const accepted = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['checkout', '-q', 'HEAD~1', '--', '.'])
  git(dir, ['commit', '-qm', 'Restore full project inputs from the recorded build tree'])
  const forward = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['checkout', '-q', '--orphan', 'elsewhere'])
  writeFileSync(join(dir, 'chapter.qmd'), '# Elsewhere\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'unrelated'])
  const unrelated = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['checkout', '-q', 'main'])
  return { dir, accepted, forward, unrelated }
}

// `sourceHead` is the head the stub reports, or a function of how many times
// it has been asked, so a test can move it between the audit and the binding.
async function withStubServer(sourceHead, run) {
  const requests = []
  let asked = 0
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.url === `/api/projects/${PROJECT}/source-head`) {
      asked += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ revision: typeof sourceHead === 'function' ? sourceHead(asked) : sourceHead }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not served by the stub' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(`http://127.0.0.1:${server.address().port}`, requests)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

async function withDaemon(serverUrl, run) {
  const dir = mkdtempSync(join(tmpdir(), 'relink-source-head-daemon-'))
  mkdirSync(join(dir, 'projects'), { recursive: true })
  writeFileSync(join(dir, 'server.yaml'), '')
  writeFileSync(join(dir, 'daemon.yaml'), [
    'machineId: relink-source-head-test',
    'statusScanSeconds: 60',
    `tmuxSocket: relink-source-head-${process.pid}`,
    'environments:',
    '  default: test',
    '  values:',
    '    test:',
    `      database: ${serverUrl}`,
    `      store: ${serverUrl}`,
    '      licenseKey: ""',
  ].join('\n'))
  // The teaching guard admits explicit operations only from a managed
  // runtime (a deployed -current tree or an installed role checkout), and
  // this protocol test runs from a plain checkout. Stub only that guard, as
  // project-link-restore.test.mjs does; the daemon, its RPC and Git are real.
  const guardUrl = pathToFileURL(join(ROOT, 'shared', 'teaching-guard.mjs')).href
  const loader = join(dir, 'teaching-window-stub.mjs')
  writeFileSync(loader, `import { mock } from 'node:test';\nconst guard = await import(${JSON.stringify(guardUrl)});\nmock.module(${JSON.stringify(guardUrl)}, { namedExports: { ...guard, requireTeachingOperation: async () => 'isolated protocol test' } });\n`)
  const child = spawn(process.execPath, ['--experimental-test-module-mocks', '--import', loader, 'bin/fleet-daemon.mjs'], {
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
    await run(daemonLifecycleSocketPath(dir, 'test'), () => log)
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => { if (child.exitCode !== null) resolve(); else child.on('exit', resolve) })
    rmSync(dir, { recursive: true, force: true })
  }
}

function link(socketPath, sourceDir, { documentRoots = ['chapter.qmd'], declared = ['chapter.qmd'], seedRevision = 'HEAD', ...flags } = {}) {
  return callLocalDaemonRpc('project-source-link', {
    project: PROJECT,
    sourceDir,
    projectMetadata: { name: PROJECT, documentRoots: declared.map(path => ({ path, format: 'qmd' })) },
    documentRoots,
    seedRevision,
    continueServerSourceHead: true,
    ...flags,
  }, { socketPath, timeoutMs: 60_000 })
}

// Neither a seed push (`/git/...`) nor `/history/shadow` was asked for.
function onlySourceHead(requests) {
  return requests.filter(request => !request.endsWith(`/api/projects/${PROJECT}/source-head`)
    && (request.includes('/git/') || request.includes('/history/')))
}

test('a link head that descends from the accepted source head passes the audit and adopts nothing', async () => {
  const { dir, accepted } = checkout()
  try {
    await withStubServer(accepted, async (serverUrl, requests) => withDaemon(serverUrl, async (socketPath, log) => {
      const error = await link(socketPath, dir).then(() => null, failure => failure)
      // Past the audit, the link stops at registration: the stub serves no
      // daemon socket. Every audit failure names the source head instead.
      assert.ok(error, 'the stub cannot register a binding, so the link still fails after the audit')
      assert.doesNotMatch(error.message, /source head|document roots|different audits/, error.message)
      assert.match(log(), new RegExp(`descends from the server's accepted source head ${accepted}`))
      assert.deepEqual(onlySourceHead(requests), [], `no seed or history request: ${requests.join(', ')}`)
      assert.equal(requests.filter(request => request.endsWith('/source-head')).length, 2, 'audited, then read again before binding')
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an accepted source head that is not an ancestor of the link head refuses the link', async () => {
  const { dir, unrelated } = checkout()
  try {
    await withStubServer(unrelated, async (serverUrl, requests) => withDaemon(serverUrl, async socketPath => {
      await assert.rejects(link(socketPath, dir),
        new RegExp(`accepted source head ${unrelated} is present in .* but is not an ancestor of HEAD`))
      assert.deepEqual(onlySourceHead(requests), [])
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an accepted source head this checkout does not hold refuses the link', async () => {
  const { dir } = checkout()
  const absent = 'a'.repeat(40)
  try {
    await withStubServer(absent, async serverUrl => withDaemon(serverUrl, async socketPath => {
      await assert.rejects(link(socketPath, dir), new RegExp(`accepted source head ${absent} is not in `))
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the audit keeps the declared roots: none, different ones, or none declared, refuse', async () => {
  const { dir, accepted } = checkout()
  try {
    await withStubServer(accepted, async (serverUrl, requests) => withDaemon(serverUrl, async socketPath => {
      await assert.rejects(link(socketPath, dir, { documentRoots: [] }), /this link names none/)
      await assert.rejects(link(socketPath, dir, { documentRoots: ['other.qmd'] }),
        /keeps the project's document roots \(chapter\.qmd\), and this link names other\.qmd/)
      await assert.rejects(link(socketPath, dir, { declared: [] }), /the server declares none/)
      await assert.rejects(link(socketPath, dir, { acceptContainedServerHistory: true }), /different audits/)
      assert.deepEqual(requests.filter(request => request.endsWith('/source-head')), [], 'a refused root check never asks for the source head')
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the audit is held to the checkout HEAD: --version is refused', async () => {
  const { dir, accepted, forward } = checkout()
  try {
    await withStubServer(accepted, async (serverUrl, requests) => withDaemon(serverUrl, async socketPath => {
      await assert.rejects(link(socketPath, dir, { seedRevision: forward }),
        new RegExp(`audits the checkout's own HEAD, and this link names ${forward}`))
      await assert.rejects(link(socketPath, dir, { seedBranch: 'main', seedRevision: forward }),
        new RegExp(`this link names main@${forward}`))
      assert.deepEqual(requests.filter(request => request.endsWith('/source-head')), [])
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a server head that moves between the audit and the binding refuses the link', async () => {
  const { dir, accepted, forward } = checkout()
  try {
    // Audited at the accepted head; by the second read the server has accepted the forward commit.
    await withStubServer(asked => (asked === 1 ? accepted : forward), async serverUrl => withDaemon(serverUrl, async socketPath => {
      await assert.rejects(link(socketPath, dir),
        new RegExp(`server's accepted source head moved from ${accepted} to ${forward} after the audit`))
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a checkout HEAD that moves between the audit and the binding refuses the link', async () => {
  const { dir, accepted, forward } = checkout()
  let moved = null
  try {
    // The second read of the server head comes after the audit and before the
    // checkout is read again; a commit made there is a checkout that moved.
    const head = asked => {
      if (asked === 2) {
        writeFileSync(join(dir, 'chapter.qmd'), '# Chapter, edited\n')
        git(dir, ['commit', '-qam', 'edited after the audit'])
        moved = git(dir, ['rev-parse', 'HEAD'])
      }
      return accepted
    }
    await withStubServer(head, async serverUrl => withDaemon(serverUrl, async socketPath => {
      const error = await link(socketPath, dir).then(() => null, failure => failure)
      assert.ok(moved, 'the checkout was moved')
      assert.match(error?.message || '', new RegExp(`checkout's HEAD moved from ${forward} to ${moved} after the audit`))
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
