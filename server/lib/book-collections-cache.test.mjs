import assert from 'node:assert/strict'
import test from 'node:test'
import { createHook } from 'node:async_hooks'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, closeProjectStore, createProject, updateProject, sourceLifecycleStore } from './project-store.mjs'
import { deriveBookCollections, bookNeighboursForMember } from './book-collections.mjs'

// The course's own release rule, copied from its repository at 39883d731.
const GENERATE_INDEX = readFileSync(new URL('./fixtures/course-release/bin/generate-index.py', import.meta.url), 'utf8')

test('real collection reads reuse scans and invalidate navigation inputs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'book-navigation-cache-'))
  const registry = join(root, 'bindings.json')
  const previousRegistry = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = registry
  let spawns = 0
  let onNextSpawn = null
  const hook = createHook({ init(_id, type) {
    if (type !== 'PROCESSWRAP') return
    spawns++
    const run = onNextSpawn
    onNextSpawn = null
    run?.()
  } })
  hook.enable()
  try {
    await initProjectStore(join(root, 'projects'))
    for (const name of ['a', 'b']) {
      createProject({ name, mainFile: `chapters/${name}.qmd`, format: 'quarto' })
    }
    // Real lifecycle journals, accepted Git revisions and manifests, including
    // unrelated carriers: no mocked scanner or artificial timing delay.
    const owners = []
    for (let i = 0; i < 12; i++) {
      const name = `carrier-${i}`
      createProject({ name, mainFile: 'index.qmd', format: 'quarto' })
      const lifecycle = await sourceLifecycleStore(name)
      const git = await lifecycle.gitRepository()
      const revision = await git.acceptRevision({ project: name, files: [
        { path: '_quarto.yml', content: 'book:\n  chapters:\n    - chapters/a.qmd\n    - chapters/b.qmd\n' },
        { path: 'index.qmd', content: '---\nsubtitle: Fall 2099\n---\n' },
        { path: 'bin/generate-index.py', content: GENERATE_INDEX },
      ] })
      lifecycle.recordRevisionAdmission(name, revision, 1)
      owners.push({ name, lifecycle, git, revision })
    }
    const measure = async () => {
      const before = spawns, start = performance.now()
      const result = await deriveBookCollections()
      return { result, spawns: spawns - before, ms: performance.now() - start }
    }
    const cold = await measure()
    const warm = await measure()
    assert.ok(cold.spawns > 0)
    assert.equal(warm.spawns, 0, 'a repeated read must not open Git processes for any carrier')
    assert.deepEqual(warm.result, cold.result)
    assert.deepEqual(bookNeighboursForMember('a', warm.result.collections), { prev: null, next: 'b' })
    t.diagnostic(JSON.stringify({ carriers: owners.length, coldMs: cold.ms, warmMs: warm.ms, coldGitProcesses: cold.spawns, warmGitProcesses: warm.spawns }))
    // Consumers cannot mutate the shared result.
    warm.result.collections.length = 0
    assert.ok((await measure()).result.collections.length)

    await updateProject('b', { archived: true })
    let changed = await measure()
    assert.ok(changed.spawns > 0)
    assert.deepEqual(bookNeighboursForMember('a', changed.result.collections), { prev: null, next: null })
    await updateProject('b', { archived: false })
    assert.equal(bookNeighboursForMember('a', (await measure()).result.collections).next, 'b')
    await updateProject('b', { mainFile: 'chapters/other.qmd', documentRoots: [] })
    assert.equal(bookNeighboursForMember('a', (await measure()).result.collections).next, null)
    await updateProject('b', { mainFile: 'chapters/b.qmd' })
    await measure()

    writeFileSync(registry, JSON.stringify({ bindings: { a: { project: 'a' } } }))
    assert.equal(bookNeighboursForMember('a', (await measure()).result.collections).next, null)
    writeFileSync(registry, JSON.stringify({ bindings: { a: { project: 'a' }, b: { project: 'b' } } }))
    assert.equal(bookNeighboursForMember('a', (await measure()).result.collections).next, 'b')

    const output = join(root, 'projects/b/output')
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'toc.json'), JSON.stringify([{ title: 'Published B' }]))
    changed = await measure()
    assert.equal(changed.result.collections[0].members.find(member => member.name === 'b').title, 'Published B')

    // An explicit project rename must survive both the served document title
    // and the collection cache. Unedited titles keep the existing derivation.
    await updateProject('b', { title: 'Renamed B', titleEdited: true })
    assert.equal((await measure()).result.collections[0].members.find(member => member.name === 'b').title, 'Renamed B')
    await updateProject('b', { titleEdited: false })
    assert.equal((await measure()).result.collections[0].members.find(member => member.name === 'b').title, 'Published B')

    // A new accepted source revision changes both order and release state.
    // Release is the course's rule: a member is released when its own document is ready.
    for (const owner of owners) {
      const revision = await owner.git.acceptRevision({ project: owner.name, parent: owner.revision, files: [
        { path: '_quarto.yml', content: 'book:\n  chapters:\n    - chapters/b.qmd\n    - chapters/a.qmd\n' },
        { path: 'bin/generate-index.py', content: GENERATE_INDEX },
      ] })
      owner.lifecycle.recordRevisionAdmission(owner.name, revision, 2)
    }
    // Release now follows the member's own document: b is marked ready.
    const b = await sourceLifecycleStore('b')
    const bRevision = await (await b.gitRepository()).acceptRevision({ project: 'b', files: [
      { path: 'chapters/b.qmd', content: '---\ntitle: B\nready: true\n---\nBody.\n' },
    ] })
    b.recordRevisionAdmission('b', bRevision, 1)
    // Concurrent identical cold reads share one scan and have isolated results.
    spawns = 0
    const concurrent = await Promise.all([deriveBookCollections(), deriveBookCollections()])
    // b now has a revision: read its config trailer and config, then its own
    // source once for all 12 carriers, never once per carrier.
    assert.equal(spawns, cold.spawns + 3)
    assert.deepEqual(concurrent[0], concurrent[1])
    assert.notEqual(concurrent[0], concurrent[1])
    assert.deepEqual(bookNeighboursForMember('a', concurrent[0].collections), { prev: 'b', next: null })
    assert.equal(cold.result.collections[0].members.find(member => member.name === 'b').released, false)
    assert.equal(concurrent[0].collections[0].members.find(member => member.name === 'b').released, true)
    assert.equal((await measure()).spawns, 0)

    // Change binding input while an uncached scan is actually reading Git.
    // The old result may answer its original request, but must not be reused.
    writeFileSync(join(output, 'toc.json'), JSON.stringify([{ title: 'New title' }]))
    onNextSpawn = () => writeFileSync(registry, JSON.stringify({ bindings: { a: { project: 'a' } } }))
    await measure()
    const afterConcurrentChange = await measure()
    assert.ok(afterConcurrentChange.spawns > 0)
    assert.deepEqual(bookNeighboursForMember('a', afterConcurrentChange.result.collections), { prev: null, next: null })
    assert.equal((await measure()).spawns, 0)

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    t.mock.timers.tick(30_001)
    assert.ok((await measure()).spawns > 0, 'expiry bounds stale external repairs even without a changed key')
    t.mock.timers.reset()
  } finally {
    hook.disable()
    if (previousRegistry === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previousRegistry
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
