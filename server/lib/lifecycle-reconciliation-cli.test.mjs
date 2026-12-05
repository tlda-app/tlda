import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import express from 'express'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'tlda-reconcile-cli-config-'))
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

const { default: projectsRouter } = await import('../routes/projects.mjs')
const { BuildQueueStore } = await import('./build-queue-store.mjs')
const { closeProjectStore, createProject, initProjectStore, getProjectsDir, sourceLifecycleStore } = await import('./project-store.mjs')
const { projectRevisionStatus } = await import('./source-lifecycle.mjs')
// What a reconcile writes is the journal row; the status reads it through the
// build queue, so it is not the instrument for "nothing was written".
const storedBuildState = async (name, revision) => (await sourceLifecycleStore(name)).listRevisionLifecycles(name)
  .find(row => row.sourceRevision === revision)?.build?.state

const exec = promisify(execFile)

/**
 * The real command against the real route, end to end.
 *
 * WHAT THIS PROVES and what it does not. It proves the CLI and the route carry
 * the plan and the apply faithfully: what the operator reads is what the server
 * planned, `--apply` is refused without an evidence directory, the before-state
 * lands before the write, and the restored phase is what the status route then
 * reports. It does NOT re-prove that the stranded state arises the way it did
 * in the field -- `lifecycle-reconciliation-run.test.mjs` does that, driving the
 * real dispatcher and the very writer whose duplicate-admission call stranded
 * these entries. Here the stored state is built directly in the two stores,
 * because this test is about the surfaces above them, and the dispatcher the
 * route constructs for itself must read the same on-disk queue.
 */
test('the real CLI plans, refuses an unrecorded apply, then restores and reports', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-reconcile-cli-'))
  const evidenceDir = mkdtempSync(join(tmpdir(), 'tlda-reconcile-cli-evidence-'))
  await initProjectStore(root)
  createProject({ name: 'paper', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  createProject({ name: 'deck', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })

  // The queue store at the path the server's own dispatcher opens, so the route
  // and this test are looking at one set of rows rather than two.
  const queueStore = new BuildQueueStore(join(getProjectsDir(), '.build-queue.sqlite'))
  const strand = async (project, revision, state, reason) => {
    const { row } = queueStore.admit({
      project, revision, daemonId: 'd1', branch: 'main', kind: 'build',
      fractionalPriority: 0.5, state, reason,
    })
    const lifecycle = await sourceLifecycleStore(project)
    lifecycle.recordRevisionAdmission(project, revision, row.id)
    return row
  }
  // A completed row and a killed one, so the breakout has two different
  // restorations to report. Both land in the `older` bucket here and that is
  // honest: an entry's population comes from the timestamp its reset left, and
  // no supported writer can stamp 31 October 2026 on a row created today. The
  // sweep-versus-older split is proved directly over constructed rows in
  // `lifecycle-reconciliation.test.mjs`; what this test shows is that whatever
  // the server planned is what the operator reads.
  const paperRow = await strand('paper', 'r1', 'complete', null)
  const deckRow = await strand('deck', 'r9', 'killed', 'superseded')
  assert.ok(paperRow.id && deckRow.id)

  const app = express()
  // As the real server does, at `server/unified-server.mjs`'s
  // `app.use(express.json({ limit: '50mb' }))`, which runs before the projects
  // routes are mounted. Without it this route reads no body and silently plans
  // instead of applying -- which is how this test caught its own omission.
  app.use(express.json())
  app.use('/api/projects', projectsRouter)
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    queueStore.close()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
    rmSync(evidenceDir, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${server.address().port}`
  const cli = join(import.meta.dirname, '../../cli/tlda.mjs')
  const run = args => exec(process.execPath, [cli, 'project', 'reconcile-lifecycle', ...args, '--server', url], { timeout: 30000 })

  // 1. The dry run: the plan, and nothing written.
  const dry = await run([])
  assert.match(dry.stdout, /Would restore 2 revision lifecycle\(s\) across 2 project\(s\)/)
  assert.match(dry.stdout, /older entries \(a separate, earlier defect\): 2 in 2 project\(s\)/)
  assert.match(dry.stdout, /queue row said:\s+complete 1, killed 1/)
  assert.match(dry.stdout, /restored phase:\s+built 1, superseded 1/)
  assert.match(dry.stdout, /1 of these are inferred, not read/)
  // The inferred `complete` restoration here IS its project's only revision,
  // so it is the latest and the output has to name it rather than reassure.
  assert.match(dry.stdout, /1 of the inferred restorations IS a project's latest revision/)
  assert.match(dry.stdout, /paper r1 → built/)
  assert.match(dry.stdout, /Nothing was written\. Re-run with --apply/)
  assert.equal(await storedBuildState('paper', 'r1'), 'pending', 'the dry run left the stranded row exactly as it was')

  // 2. --apply without --evidence-dir is refused by the CLI, before any request.
  await assert.rejects(() => run(['--apply']), error => {
    assert.match(error.stderr, /--apply requires --evidence-dir/)
    assert.equal(error.code, 1)
    return true
  })
  assert.equal(await storedBuildState('paper', 'r1'), 'pending', 'and the refusal wrote nothing')

  // 3. The real run.
  const applied = await run(['--apply', '--evidence-dir', evidenceDir])
  assert.match(applied.stdout, /Restored 2 revision lifecycle\(s\) across 2 project\(s\)/)
  assert.match(applied.stdout, /Before-state recorded at .* before the first write/)
  const beforePath = applied.stdout.match(/Before-state recorded at (\S+) before the first write/)[1]
  assert.ok(existsSync(beforePath))
  const before = JSON.parse(readFileSync(beforePath, 'utf8'))
  assert.equal(before.plannedWrites, 2)
  assert.equal(before.projects.paper[0].build.state, 'pending', 'the record holds the state as it was')
  assert.equal(before.projects.deck[0].build.state, 'pending')

  // 4. The surface the symptom was reported on.
  const paperStatus = await (await fetch(`${url}/api/projects/paper/build/status`)).json()
  assert.equal(paperStatus.status, 'success', 'the completed revision reads success, not building')
  assert.equal(paperStatus.sourceRevision, 'r1')
  const deckStatus = await (await fetch(`${url}/api/projects/deck/build/status`)).json()
  assert.equal(deckStatus.status, 'superseded', 'and the killed one reads superseded')
  assert.equal((await statusOfJournal('paper')).version, undefined, 'no version record was fabricated')
  assert.equal((await statusOfJournal('paper')).acceptSeq, paperRow.id, 'acceptSeq was left alone')

  // 5. Idempotent: a second run finds nothing to do.
  const again = await run([])
  assert.match(again.stdout, /No revision lifecycle is stranded/)
  assert.match(again.stdout, /journal already agrees with its queue row/)
})

async function statusOfJournal(name) {
  return projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))
}
