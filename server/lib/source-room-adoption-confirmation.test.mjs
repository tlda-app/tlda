import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'

for (const aligns of [false, true]) test(`an unchanged adoption ${aligns ? 'succeeds after' : 'refuses without'} actual room alignment`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-adoption-confirmation-'))
  const path = 'doc.qmd'
  const target = join(root, 'paper', '.source-room', 'working', path)
  const manager = {
    bindSource() {}, sync: async () => {}, queuePaths() {},
    standOnWorkBranch: async () => ({ ok: true }),
    submitRoomFiles: async (_project, operation) => {
      if (aligns) {
        writeFileSync(target, operation.files[0].content)
        operation.onMaterialized({ path, present: true, revision: 'a'.repeat(40), acceptedRevision: null })
      }
      return { ok: true, status: 'unchanged', revision: null }
    },
  }
  const daemon = createSourceRoomDaemon({
    projectDir: name => join(root, name), readProject: async name => ({ name, mainFile: path }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({ head: async () => null }) }),
    readClientSourceManifest: async () => [path], gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(), pushDelayMs: 60_000,
  })
  t.after(() => { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const room = await daemon.getRoom('paper', path)
  room.ytext.insert(0, 'retained draft\n')
  const result = await daemon.submitFiles('paper', { expectedRevision: null, files: [{ path, content: 'chosen source\n' }] })
  assert.equal(result.status, aligns ? 202 : 409)
  assert.equal(result.body.ok, aligns)
  assert.equal(room.ytext.toString(), aligns ? 'chosen source\n' : 'retained draft\n')
  assert.equal(readFileSync(target, 'utf8'), room.ytext.toString())
  if (!aligns) assert.match(result.body.error, /not confirmed/)
})
