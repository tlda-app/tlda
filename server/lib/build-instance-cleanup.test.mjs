import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

for (const stop of ['SIGTERM', 'disconnect']) {
  test(`${stop} removes a private instance during materialization and preserves neighboring files`, { timeout: 10000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-cleanup-test-'))
    const neighbor = join(root, 'writer')
    mkdirSync(neighbor)
    writeFileSync(join(neighbor, 'draft.qmd'), 'unpublished writer text')
    const fixture = join(root, 'worker.mjs')
    writeFileSync(fixture, `
      import { installBuildInstanceCleanup } from ${JSON.stringify(new URL('./build-instance-cleanup.mjs', import.meta.url).href)}
      import { materializeBuildInstance } from ${JSON.stringify(new URL('./build-instance.mjs', import.meta.url).href)}
      const cleanup = installBuildInstanceCleanup()
      let allocated
      await materializeBuildInstance({
        name: 'paper', sourceRevision: 'source', buildTree: 'inputs', temporaryRoot: ${JSON.stringify(root)},
        onAllocated(root) { allocated = root; cleanup.track(root) },
        lifecycle: {
          readRevision: async () => ({ files: [{ path: 'main.md', mode: '100644' }] }),
          readRevisionFiles: async () => {
            process.send({ root: allocated })
            await new Promise(() => {})
          },
        },
      })
    `)
    const child = fork(fixture, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: [] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }) })
    const ready = await Promise.race([
      once(child, 'message').then(([message]) => message),
      once(child, 'exit').then(([code]) => { throw new Error(`worker exited ${code}: ${output}`) }),
    ])
    assert.ok(existsSync(ready.root))
    const exited = once(child, 'exit')
    if (stop === 'disconnect') child.disconnect()
    else child.kill(stop)
    const [code, signal] = await exited
    assert.equal(code, stop === 'disconnect' ? 0 : 143)
    assert.equal(signal, null)
    assert.equal(existsSync(ready.root), false, output)
    assert.equal(readFileSync(join(neighbor, 'draft.qmd'), 'utf8'), 'unpublished writer text')
    assert.match(output, /removed private instance/)
  })
}
