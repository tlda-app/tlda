import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The wait behind opening a clicked file stops when the build for its revision
// ended without serving it. That build's lifecycle row keeps the `pending` its
// admission stored; only the queue says it was replaced, cancelled, or cannot
// be found, and without reading it the wait ran out its 120 seconds and failed
// with no reason (trust review, task fleet:dfb4-mwc4s2mh).
const configDir = mkdtempSync(join(tmpdir(), 'tlda-served-wait-config-'))
const previousConfig = process.env.TLDA_CONFIG_DIR
const previousEnv = process.env.TLDA_ENV
process.env.TLDA_CONFIG_DIR = configDir
delete process.env.TLDA_ENV
writeFileSync(join(configDir, 'server.yaml'), '{}\n')
writeFileSync(join(configDir, 'daemon.yaml'), JSON.stringify({
  environments: { default: 'test', values: { test: {
    database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '',
  } } },
}))
after(() => {
  if (previousConfig === undefined) delete process.env.TLDA_CONFIG_DIR
  else process.env.TLDA_CONFIG_DIR = previousConfig
  if (previousEnv !== undefined) process.env.TLDA_ENV = previousEnv
  rmSync(configDir, { recursive: true, force: true })
})

const { waitForServedDocument } = await import('../routes/projects.mjs')
const { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } = await import('./project-store.mjs')
const { setBuildSubmissionReader } = await import('./project-revision-status.mjs')

const revision = 'b'.repeat(40)

async function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-served-wait-'))
  await initProjectStore(root)
  t.after(async () => { setBuildSubmissionReader(null); await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'notes', documentRoots: [{ path: 'notes.md', format: 'markdown' }] })
  ;(await sourceLifecycleStore('notes')).recordRevisionAdmission('notes', revision, 41)
}

for (const [reason, expected] of [['superseded', /ended superseded/], ['cancelled', /ended cancelled/]]) {
  test(`a ${reason} build stops the wait with its reason`, async t => {
    await project(t)
    setBuildSubmissionReader(id => (id === 41 ? { project: 'notes', revision, state: 'killed', reason } : null))
    const started = Date.now()
    await assert.rejects(waitForServedDocument('notes', 'notes.md', 'notes.html', revision), expected)
    assert.ok(Date.now() - started < 5000, 'it stops on the queue\'s answer, not the 120 s deadline')
  })
}

test('a build whose submission this queue does not hold stops the wait as unresolved', async t => {
  await project(t)
  setBuildSubmissionReader(() => null)
  await assert.rejects(waitForServedDocument('notes', 'notes.md', 'notes.html', revision), /ended unresolved.*submission 41 is not in this queue/)
})
