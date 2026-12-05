// Per-document failure disposition: one document's failure records per document,
// and the project status reflects the set (partial) rather than the failed one.
//
// A worker that dies without recording is the case recordDisposition exists for;
// here the worker dies per document, so the verdict must still be per document:
// lifecycle `partial` with the failed units named, project `partial`, and a log
// line per failure that later failures append to rather than overwrite.
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BuildQueueStore } from './build-queue-store.mjs'
import { createDispatcherWithOptions } from './build-dispatch.mjs'
import { closeProjectStore, createProject, initProjectStore, readProject, sourceLifecycleStore } from './project-store.mjs'

const DOC_A = 'chapters/a.qmd'
const DOC_B = 'chapters/b.qmd'

// A worker that dies without running its own catch: no diagnostics RPC, no
// recordBuildResult, just a bare exit. Failures named here exit nonzero;
// every other document exits clean.
function docTransport(failDocs) {
  return {
    start(job, { onExit }) {
      setImmediate(() => {
        if (failDocs.has(job.documentRoot || '')) onExit(137)
        else onExit(0)
      })
      return { cancel() {} }
    },
  }
}

async function waitForLifecycle(lifecycle, name, revision, timeoutMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const row = lifecycle.listRevisionLifecycles(name).find(item => item.sourceRevision === revision)
    if (row && row.build?.state !== 'pending') return row
    await new Promise(r => setTimeout(r, 20))
  }
  const row = lifecycle.listRevisionLifecycles(name).find(item => item.sourceRevision === revision)
  throw new Error(`timed out waiting for a terminal build phase; last: ${JSON.stringify(row?.build)}`)
}

async function waitForRow(dispatcher, name, revision, document, timeoutMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const row = dispatcher.store.get(name, revision, document)
    if (row && ['complete', 'failed', 'killed'].includes(row.state)) return row
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`timed out waiting for ${document || '(scope)'} to settle`)
}

async function setupProject(t, tag) {
  const root = mkdtempSync(join(tmpdir(), `tlda-disposition-perdoc-${tag}-`))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'book', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  return { root }
}

test('one failed document and one good document read partial, naming the failed one', async t => {
  const { root } = await setupProject(t, 'mixed')
  const dispatcher = createDispatcherWithOptions(docTransport(new Set([DOC_A])), {
    store: new BuildQueueStore(':memory:'),
  })
  await dispatcher.admitBuild('book', { revision: 'r1', document: DOC_A, daemonId: 'd1', branch: 'main' })
  const lifecycle = await sourceLifecycleStore('book')
  const failed = await waitForLifecycle(lifecycle, 'book', 'r1')
  assert.equal(failed.build.state, 'partial')
  assert.deepEqual([...(failed.build.result?.failedUnits || [])].sort(), [DOC_A])
  assert.equal((await readProject('book')).buildStatus, 'partial')

  await dispatcher.admitBuild('book', { revision: 'r1', document: DOC_B, daemonId: 'd1', branch: 'main' })
  const goodRow = await waitForRow(dispatcher, 'book', 'r1', DOC_B)
  assert.equal(goodRow.state, 'complete')

  // The success lands without moving the verdict: the set still holds a failure.
  const settled = lifecycle.listRevisionLifecycles('book').find(item => item.sourceRevision === 'r1')
  assert.equal(settled.build.state, 'partial')
  assert.deepEqual([...(settled.build.result?.failedUnits || [])].sort(), [DOC_A])
  assert.equal((await readProject('book')).buildStatus, 'partial')

  // The failure names its document where the reader looks.
  assert.ok(existsSync(join(root, 'book', 'build.log')), 'the disposition must leave a log')
  assert.match(readFileSync(join(root, 'book', 'build.log'), 'utf8'), new RegExp(DOC_A.replace('.', '\\.')))
})

test('two failed documents accumulate units and log lines instead of clobbering', async t => {
  const { root } = await setupProject(t, 'accumulate')
  const dispatcher = createDispatcherWithOptions(docTransport(new Set([DOC_A, DOC_B])), {
    store: new BuildQueueStore(':memory:'),
  })
  await dispatcher.admitBuild('book', { revision: 'r1', document: DOC_A, daemonId: 'd1', branch: 'main' })
  const lifecycle = await sourceLifecycleStore('book')
  await waitForLifecycle(lifecycle, 'book', 'r1')
  await dispatcher.admitBuild('book', { revision: 'r1', document: DOC_B, daemonId: 'd1', branch: 'main' })
  await waitForRow(dispatcher, 'book', 'r1', DOC_B)

  const settled = lifecycle.listRevisionLifecycles('book').find(item => item.sourceRevision === 'r1')
  assert.equal(settled.build.state, 'partial')
  assert.deepEqual([...(settled.build.result?.failedUnits || [])].sort(), [DOC_A, DOC_B].sort())
  assert.equal((await readProject('book')).buildStatus, 'partial')

  const log = readFileSync(join(root, 'book', 'build.log'), 'utf8')
  assert.match(log, new RegExp(DOC_A.replace('.', '\\.')))
  assert.match(log, new RegExp(DOC_B.replace('.', '\\.')))
})
