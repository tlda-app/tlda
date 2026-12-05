// Startup recovery does not re-tell a refusal the project has moved past.
//
// Measured on a live server: a proposal refused for an unreadable Quarto
// config was announced again at every server start, although the daemon had
// pushed it once and the project's accepted head had since moved on to a
// descendant of it. Recovery re-admits every proposal ref on disk, and a
// refused ref stays on disk.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'tlda-recovery-superseded-config-'))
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

const { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } = await import('./project-store.mjs')
const { recoverProposalBuilds, setAdmissionOutcomeNotifier } = await import('./build-dispatch.mjs')
const { proposalRef } = await import('./git-proposals.mjs')

const git = (gitDir, ...args) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env: {
  ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim()

test('a never-queued proposal the accepted head descends from is not re-admitted or re-told at startup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-recovery-superseded-'))
  t.after(async () => {
    setAdmissionOutcomeNotifier(null)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await initProjectStore(root)
  createProject({ name: 'paper', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const { gitDir } = await (await sourceLifecycleStore('paper')).gitRepository()

  const tree = git(gitDir, 'mktree', '--missing')
  const refused = git(gitDir, 'commit-tree', tree, '-m', 'the refused proposal')
  const accepted = git(gitDir, 'commit-tree', tree, '-p', refused, '-m', 'the next proposal, accepted')
  const elsewhere = git(gitDir, 'commit-tree', tree, '-m', 'a proposal the head does not descend from')
  git(gitDir, 'update-ref', 'refs/tlda/source/paper', accepted)
  git(gitDir, 'update-ref', proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: refused }), refused)
  git(gitDir, 'update-ref', proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: elsewhere }), elsewhere)

  const outcomes = []
  setAdmissionOutcomeNotifier(detail => { outcomes.push(detail) })
  await recoverProposalBuilds()

  const told = outcomes.filter(detail => detail.revision != null).map(detail => detail.revision)
  assert.ok(!told.includes(refused), 'the superseded refusal is not admitted or told again')
  // Positive control: recovery still reaches a proposal the head has not moved past.
  assert.ok(told.includes(elsewhere), 'a proposal the accepted head does not descend from is still recovered')
})
