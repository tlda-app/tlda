import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'tlda-clicked-live-'))
process.env.TLDA_CONFIG_DIR = join(root, 'config')
mkdirSync(process.env.TLDA_CONFIG_DIR)
writeFileSync(join(process.env.TLDA_CONFIG_DIR, 'server.yaml'), `uploadDir: ${JSON.stringify(join(root, 'uploads'))}\n`)
const express = (await import('express')).default
const { createGitSyncManager } = await import('../daemon/git-sync-manager.mjs')
const { adoptClickedSourceDocument } = await import('../server/lib/clicked-source-owner.mjs')
const { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore, readProject } = await import('../server/lib/project-store.mjs')
const { publishBuildInstance } = await import('../server/lib/build-dispatch.mjs')
const { initSyncRooms, closeAllRooms, putShape, getRecord } = await import('../server/lib/sync-rooms.mjs')
const { markdownDocumentColumnForOutputFile } = await import('../server/lib/document-columns.mjs')
const { renderMarkdownColumnHtml } = await import('../server/lib/build-markdown.mjs')
const { default: projectsRouter } = await import('../server/routes/projects.mjs')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// Backend integration, not browser acceptance: real route, checkout, native
// watcher, Git proposals, source publisher and room records. Only daemon RPC
// and the build-queue admission/worker boundary are replaced in-process.
test('nonowner-first click adopts the original file and native edits refresh its live column', { timeout: 45000 }, async () => {
  const projects = join(root, 'projects')
  const checkout = join(root, 'checkout')
  const warnings = []
  let manager, server
  initSyncRooms(projects, { evictIdleRooms: false })
  try {
    await initProjectStore(projects)
    createProject({ name: 'paper', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore('paper')
    const repository = await lifecycle.gitRepository()
    git(root, 'init', '-b', 'tlda/paper', checkout)
    git(checkout, 'config', 'user.name', 'fixture')
    git(checkout, 'config', 'user.email', 'fixture@example.test')
    writeFileSync(join(checkout, 'main.md'), '# Main\n')
    git(checkout, 'add', '.')
    git(checkout, 'commit', '-m', 'base')
    git(checkout, 'push', repository.gitDir, 'HEAD:refs/tlda/source/paper')
    mkdirSync(join(projects, 'paper', 'source'), { recursive: true })
    writeFileSync(join(projects, 'paper', 'source', 'main.md'), '# Main\n')
    let seq = 0
    const published = []
    manager = createGitSyncManager({
      bindingsFile: join(root, 'bindings.json'), daemonId: 'owner', server: 'http://unused.test',
      remoteUrlFor: () => repository.gitDir, quietMs: 30, recoverySweepMs: 60000,
      log: { info() {}, warn(x) { warnings.push(String(x)) }, error(x) { warnings.push(String(x)) } },
      addDocumentRoot: async ({ project, path }) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${project}/document-roots`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
        })
        const result = await response.json()
        assert.equal(response.status, 200, JSON.stringify(result))
        return result.documentRoots
      },
      onProposalSubmitted: async ({ revision }) => {
        const instance = join(root, `instance-${++seq}`)
        mkdirSync(join(instance, 'source'), { recursive: true })
        mkdirSync(join(instance, 'output'))
        const manifest = await repository.readManifest(revision)
        const files = await repository.readRevisionFiles(revision, manifest.map(file => file.path))
        for (const [path, bytes] of files) {
          const target = join(instance, 'source', path)
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, bytes)
        }
        const result = await publishBuildInstance('paper', revision, seq, instance, [], ['source'])
        assert.equal(result.published, true)
        published.push(revision)
      },
    })
    manager.bindSource('paper', checkout, { documentRoots: ['main.md'] })
    await manager.sync([{ name: 'paper', mainFile: 'main.md' }])
    const original = join(checkout, 'outline.md')
    writeFileSync(original, '# Shared outline\n\nFirst original text.\n')
    const calls = []
    const app = express()
    app.use(express.json())
    app.locals.adoptClickedSourceDocument = (project, path) => adoptClickedSourceDocument({
      project, path, bindings: [{ daemonKey: 'nonowner' }, { daemonKey: 'owner' }],
      isConnected: () => true,
      send: async (key, params) => {
        calls.push([key, params.operation])
        return key === 'nonowner' ? { inRepo: false } : manager.remoteOperation(project, params.operation, params)
      },
    })
    app.locals.sourceRoomDaemon = { submitFiles() { throw new Error('must not import a snapshot') } }
    app.use('/api/projects', projectsRouter)
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/paper/parts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourcePath: original }),
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    assert.equal(body.projectPath, 'outline.md')
    assert.equal(body.title, 'Shared outline')
    assert.equal(body.live, true)
    assert.deepEqual((await readProject('paper')).documentRoots.map(root => root.path), ['main.md', 'outline.md'])
    assert.deepEqual(calls, [['nonowner', 'repo-path'], ['owner', 'repo-path'], ['owner', 'adopt-document']])
    assert.equal(git(checkout, 'ls-files', 'outline.md'), 'outline.md')
    const source = join(projects, 'paper', 'source', 'outline.md')
    assert.match(readFileSync(source, 'utf8'), /First original text/)
    const shape = {
      id: 'shape:live-outline', typeName: 'shape', type: 'html-page', parentId: 'page:page', index: 'a1',
      x: 0, y: 0, rotation: 0, isLocked: true, opacity: 1,
      props: { w: 800, h: 900, source: 'outline.md', url: '/docs/paper/outline.html' },
      meta: { temporaryMarkdownColumn: true, materializedDoc: 'paper', materializedFile: 'outline.html' },
    }
    await putShape('doc-paper', shape)
    const before = published.length
    // No synthetic watcher event and no manual submit: edit the SAME original.
    writeFileSync(original, '# Shared outline\n\nSecond original text.\n')
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && (published.length === before || !readFileSync(source, 'utf8').includes('Second original text'))) {
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    assert.ok(published.length > before, warnings.join('\n'))
    assert.match(readFileSync(source, 'utf8'), /Second original text/)
    const updated = await getRecord('doc-paper', shape.id)
    assert.match(updated.props.url, /_tldaReload=\d+/)
    const column = await markdownDocumentColumnForOutputFile('paper', 'outline.html')
    assert.ok(column, 'the production docs resolver must still resolve the adopted document')
    const html = renderMarkdownColumnHtml({ source: readFileSync(source, 'utf8'), title: 'outline', projectName: 'paper', sourceFile: 'outline.md' })
    assert.match(html, /Second original text/)
    assert.doesNotMatch(html, /First original text/)
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    await manager?.closeAll()
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
