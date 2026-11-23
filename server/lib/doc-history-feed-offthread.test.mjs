// The historical document feeder runs off the server's main thread. The
// server's `version-committed` listener hands `feedVersionCommitted` the job
// and the search child's `indexDocVersion`, exactly as below; this measures
// what that costs the main thread while a large first build is indexed from
// its whole tree: the call itself, and the longest the event loop is held at
// any point until the version is recorded.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import test from 'node:test'

import { feedVersionCommitted } from './doc-history-index.mjs'
import { FleetSearchClient } from './fleet-search-client.mjs'
import { FleetStore } from './fleet-store.mjs'

// Bounds, in ms, over the whole time the version is being indexed. The call
// only queues. After it the main thread does IPC and nothing else: no git
// output, no paragraph splitting, no copying the rows to the store thread.
// Measured here: on this branch the longest hold was ~7 ms and the main
// thread was busy ~14 ms in all; with 0a1e80aa9's listener (the feed awaited
// in the server process) ~85 ms and ~133 ms on the same tree.
const CALL_BOUND_MS = 5
const LOOP_BOUND_MS = 30
const BUSY_BOUND_MS = 60

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

// A first build of 400 documents, ~45 KB each (~18 MB), every paragraph
// distinct, so the whole tree is read and split.
function largeFirstBuild(repo) {
  for (let f = 0; f < 400; f++) {
    const paragraphs = []
    for (let p = 0; p < 150; p++) {
      paragraphs.push(`Chapter ${f} paragraph ${p}: the estimator ${f * 1000 + p} has variance that shrinks with n, `
        + `and its bias is bounded by the smoothness of the regression function in neighbourhood ${p}.\n`
        + `A second line about sample ${f}-${p} and the confidence interval it supports.`)
    }
    mkdirSync(join(repo, `chapters/part-${f % 10}`), { recursive: true })
    writeFileSync(join(repo, `chapters/part-${f % 10}/chapter-${f}.qmd`), `${paragraphs.join('\n\n')}\n`)
  }
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'Build at now'], { cwd: repo, env: GIT_ENV })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
}

test('a large first build is indexed without holding the main thread', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-doc-history-offthread-'))
  let client
  try {
    const dbPath = join(dir, 'fleet.db')
    await new FleetStore(dbPath, { taskDoc: false }).close()
    const repo = join(dir, 'projects', 'big-book', 'shadow-repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const hash = largeFirstBuild(repo)

    client = new FleetSearchClient(dbPath, { workers: 1 })
    await client.ready()

    const loop = monitorEventLoopDelay({ resolution: 5 })
    loop.enable()
    const startedAt = performance.now()
    const elu0 = performance.eventLoopUtilization()
    const run = feedVersionCommitted({ project: 'big-book', hash, repoDir: repo }, version => client.indexDocVersion(version))
    const callMs = performance.now() - startedAt
    const result = await run
    const totalMs = performance.now() - startedAt
    loop.disable()
    const busyMs = performance.eventLoopUtilization(elu0).active
    const maxLoopMs = loop.max / 1e6
    t.diagnostic(`call ${callMs.toFixed(2)}ms, longest event-loop hold ${maxLoopMs.toFixed(1)}ms, indexed in ${totalMs.toFixed(0)}ms, main thread busy ${busyMs.toFixed(1)}ms`)

    assert.equal(result.status, 'indexed', JSON.stringify(result))
    assert.equal(result.mode, 'tree', 'the first version is indexed from its whole tree')
    assert.equal(result.opened, 400)
    assert.equal(result.newBlocks, 400 * 150)
    assert.ok(callMs < CALL_BOUND_MS, `queuing the version took ${callMs.toFixed(1)}ms of the main thread (bound ${CALL_BOUND_MS}ms)`)
    assert.ok(maxLoopMs < LOOP_BOUND_MS,
      `the main thread was held for ${maxLoopMs.toFixed(1)}ms at once while the version was indexed `
      + `(bound ${LOOP_BOUND_MS}ms; indexing took ${totalMs.toFixed(0)}ms in all)`)
    assert.ok(busyMs < BUSY_BOUND_MS,
      `the main thread was busy ${busyMs.toFixed(1)}ms in all while the version was indexed (bound ${BUSY_BOUND_MS}ms)`)
  } finally {
    await client?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
