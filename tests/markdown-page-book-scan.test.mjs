import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { initProjectStore, closeProjectStore, createProject, readProject, sourceLifecycleStore } from '../server/lib/project-store.mjs'
import { bookNeighboursForMember, deriveBookCollections } from '../server/lib/book-collections.mjs'

// Opening a Markdown document (a chat chip's Go, a click) loads its page from
// /docs. That page waited on a scan of every project's accepted book manifest
// to find book neighbours -- 3-6 s cold on testing (`md_navigation` in its
// Server-Timing, 2026-11-23), cold again every 30 s and after any journal
// write -- even for a project that can be no book's member.

const CARRIERS = 12

async function seed(projectsDir) {
  await initProjectStore(projectsDir)
  for (const name of ['a', 'b']) createProject({ name, documentRoots: [{ path: `chapters/${name}.qmd`, format: 'qmd' }] })
  for (let i = 0; i < CARRIERS; i++) {
    const name = `carrier-${i}`
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({ project: name, files: [
      { path: '_quarto.yml', content: 'book:\n  chapters:\n    - chapters/a.qmd\n    - chapters/b.qmd\n' },
      { path: 'index.qmd', content: '# Carrier\n' },
    ] })
    lifecycle.recordRevisionAdmission(name, revision, 1)
  }
  createProject({ name: 'notes', documentRoots: [{ path: 'index.md', format: 'markdown' }] })
  const lifecycle = await sourceLifecycleStore('notes')
  const git = await lifecycle.gitRepository()
  const source = '# Handoff\n\nA shared Markdown document.\n'
  const revision = await git.acceptRevision({ project: 'notes', files: [{ path: 'index.md', content: source }] })
  lifecycle.recordRevisionAdmission('notes', revision, 1)
  mkdirSync(join(projectsDir, 'notes', 'source'), { recursive: true })
  writeFileSync(join(projectsDir, 'notes', 'source', 'index.md'), source)
}

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text, timing: res.headers['server-timing'] || '' }))
    }).on('error', reject)
  })
}

async function quiet(file) {
  // Startup work may run git; measure only once the log has stopped growing.
  let last = -1
  for (;;) {
    const size = existsSync(file) ? readFileSync(file).length : 0
    if (size === last) return
    last = size
    await new Promise(resolve => setTimeout(resolve, 750))
  }
}

test('a Markdown page of a project in no book is served without scanning book manifests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-markdown-book-scan-'))
  const projectsDir = join(dir, 'projects')
  await seed(projectsDir)
  closeProjectStore()

  // Every git process the server starts, by the repository it names.
  const bin = join(dir, 'bin')
  const log = join(dir, 'git.log')
  mkdirSync(bin)
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)

  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOST: '127.0.0.1',
      PORT: String(port),
      PROJECTS_DIR: projectsDir,
      TLDA_FLEET_DB: join(dir, 'fleet.db'),
      TLDA_SOURCE_BINDING_REGISTRY_PATH: join(dir, 'bindings.json'),
      TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  try {
    const deadline = Date.now() + 90_000
    while (!output.includes('Unified server running')) {
      if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
      if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    await quiet(log)
    const before = existsSync(log) ? readFileSync(log, 'utf8').split('\n').length : 0
    const page = await get(port, '/docs/notes/index.html')
    const during = (existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []).slice(before - 1)
    assert.equal(page.status, 200, page.text.slice(0, 400))
    assert.match(page.text, /A shared Markdown document/)
    const carrierReads = during.filter(line => /carrier-\d+/.test(line))
    assert.deepEqual(carrierReads, [],
      `serving notes/index.html started ${carrierReads.length} git processes on book carriers (Server-Timing: ${page.timing})`)
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the record check never excludes a project the scan finds as a linked member', async () => {
  const { mayBeLinkedBookMember } = await import('../server/lib/book-collections.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'tlda-markdown-book-member-'))
  const previousRegistry = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = join(dir, 'bindings.json')
  try {
    await seed(join(dir, 'projects'))
    const { collections } = await deriveBookCollections()
    // Positive control: the scan does find members, and they keep neighbours.
    assert.deepEqual(bookNeighboursForMember('a', collections), { prev: null, next: 'b' })
    const linked = collections.flatMap(collection => collection.members.filter(member => member.state === 'linked'))
    assert.ok(linked.length > 0)
    for (const member of linked) {
      assert.equal(mayBeLinkedBookMember(member.name, await readProject(member.name)), true, member.name)
    }
    assert.equal(bookNeighboursForMember('notes', collections), null)
    assert.equal(mayBeLinkedBookMember('notes', await readProject('notes')), false)
    // A root named for its project, by string or by root entry, is a candidate.
    assert.equal(mayBeLinkedBookMember('ch-1', { mainFile: 'index.md', documentRoots: [{ path: 'chapters/ch-1.qmd' }] }), true)
    assert.equal(mayBeLinkedBookMember('ch-1', { mainFile: 'index.md', documentRoots: ['chapters/ch-1.qmd'] }), true)
  } finally {
    closeProjectStore()
    if (previousRegistry === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previousRegistry
    rmSync(dir, { recursive: true, force: true })
  }
})
