// A project deleted while startup recovery is running is not reported as a
// recovery failure.
//
// Measured on a live server: three test projects deleted just after a restart
// were each announced as "admission failure … stage startup-recovery failed
// (Project … not found)". Recovery lists the projects once, then works through
// them one by one after the server is up; a project deleted in between is
// gone by the time its turn comes.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'tlda-recovery-deleted-config-'))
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

const { closeProjectStore, createProject, deleteProject, initProjectStore } = await import('./project-store.mjs')
const { recoverProposalBuilds, setAdmissionOutcomeNotifier } = await import('./build-dispatch.mjs')

test('a project deleted during the recovery pass is skipped, not reported as failed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-recovery-deleted-'))
  t.after(async () => {
    setAdmissionOutcomeNotifier(null)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await initProjectStore(root)
  const names = ['first-project', 'second-project']
  for (const name of names) createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })

  // Whichever project recovery reaches first, the other is deleted then,
  // after the pass has listed both: the deletion lands mid-pass.
  const outcomes = []
  let deleted = null
  setAdmissionOutcomeNotifier(async detail => {
    outcomes.push(detail)
    if (!deleted) {
      deleted = names.find(name => name !== detail.project)
      await deleteProject(deleted)
    }
  })
  await recoverProposalBuilds()

  assert.ok(deleted, 'the pass reached a project and the other was deleted mid-pass')
  const failures = outcomes.filter(detail => detail.error)
  assert.deepEqual(failures.map(detail => `${detail.project}: ${detail.error?.message || detail.error}`), [],
    'no recovery failure is reported for the deleted project')
  // Positive control: the project that still exists was recovered and its stage cleared.
  const survivor = names.find(name => name !== deleted)
  assert.ok(outcomes.some(detail => detail.project === survivor && detail.stage === 'startup-recovery' && !detail.error))
})
