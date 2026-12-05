import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import express from 'express'

import { createGitHttpHandler } from './git-http.mjs'
import { encodeRefComponent } from './source-git-store.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { historySeedRef } from '../../shared/history-seed-ref.mjs'
import { parseDaemonProposalRef } from './git-proposals.mjs'

const execFileAsync = promisify(execFile)

function git(cwd, args) {
  return execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      // This transport test submits ordinary source edits. Explicit-operation
      // refusal and override controls run through the real admission driver.
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: 'X-Tlda-Source-Operation: edit',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

test('authenticated Git HTTP admits one immutable proposal without moving shared head', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-git-http-'))
  const checkout = join(root, 'checkout')
  const project = 'paper'
  const daemonId = 'mini-testing'
  const admitted = []
  const completionLines = []
  const originalInfo = console.info
  console.info = (...args) => {
    const line = args.join(' ')
    if (line.startsWith('[git-http-receive] ')) completionLines.push(JSON.parse(line.slice('[git-http-receive] '.length)))
    else originalInfo(...args)
  }
  let refuseAdmission = false
  const outcomes = []
  let server
  try {
    await initProjectStore(join(root, 'projects'))
    createProject({ name: project, documentRoots: [{ path: 'main.tex', format: 'svg' }] })
    const lifecycle = await sourceLifecycleStore(project)
    const sourceGit = await lifecycle.gitRepository()
    const sharedHead = await sourceGit.acceptRevision({
      project,
      files: [{ path: 'main.tex', content: 'base\n' }],
      message: 'shared base',
    })
    await sourceGit.advanceHead(project, sharedHead, null)
    const app = express()
    app.use(createGitHttpHandler({
      resolveIdentity: token => token === 'secret' ? { kind: 'operator', groups: [] } : null,
      repositoryForProject: async name => (await sourceLifecycleStore(name)).gitRepository(),
      admitProposal: async proposal => {
        // Positive control: the timing must include an actual awaited callback.
        await new Promise(resolve => setTimeout(resolve, 35))
        if (refuseAdmission) throw new Error('admission refused by test')
        admitted.push(proposal)
      },
      reportAdmissionOutcome: async detail => { outcomes.push(detail) },
    }))
    server = createServer(app)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const remote = `http://${daemonId}:secret@127.0.0.1:${server.address().port}/git/${project}`

    const repository = await lifecycle.gitRepository()
    await git(root, ['clone', '--quiet', '--no-checkout', repository.gitDir, checkout])
    await git(checkout, ['checkout', '--quiet', '-b', 'work', sharedHead])
    const seedRef = historySeedRef({ daemonId, revision: sharedHead })
    const seeded = await git(checkout, ['push', remote, `${sharedHead}:${seedRef}`])
    assert.doesNotMatch(`${seeded.stdout}\n${seeded.stderr}`, /SubmittedToBuildQueue/)
    assert.equal(admitted.length, 0)
    assert.equal(completionLines.length, 1, 'discovery must not produce a second completion')
    assert.deepEqual(completionLines[0].revisions, [sharedHead])
    assert.deepEqual(completionLines[0].admissions, [])

    writeFileSync(join(checkout, 'main.tex'), 'proposal\n')
    await git(checkout, ['add', 'main.tex'])
    await git(checkout, ['commit', '--quiet', '-m', 'proposal'])
    const revision = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
    await assert.rejects(
      git(checkout, ['push', remote, `${revision}:refs/tlda/history-seeds/other-daemon/${revision}`]),
      /history seed ref|proposal ref/
    )
    await assert.rejects(
      git(checkout, ['push', '--force', remote, `${revision}:${seedRef}`]),
      /history seed ref must be a new immutable ref/
    )
    const ref = `refs/tlda/proposals/${encodeRefComponent(daemonId)}/work/${revision}`
    assert.equal(parseDaemonProposalRef(ref, 'mini:testing')?.revision, revision)
    const pushed = await git(checkout, ['push', remote, `HEAD:${ref}`])
    assert.match(`${pushed.stdout}\n${pushed.stderr}`, /SubmittedToBuildQueue/)
    assert.doesNotMatch(`${pushed.stdout}\n${pushed.stderr}`, /git-http-receive|offsetsMs|completedMs/)
    assert.equal(completionLines.length, 4, 'one line per receive, including rejected hooks')
    for (const rejected of completionLines.slice(1, 3)) {
      assert.deepEqual(rejected.admissions, [])
      assert.ok(rejected.offsetsMs.serviceClose >= rejected.offsetsMs.serviceStart)
    }
    const received = completionLines[3]
    assert.equal(received.project, project)
    assert.deepEqual(received.revisions, [revision])
    assert.equal(received.serviceExitCode, 0)
    assert.equal(received.status, 200)
    const offsets = received.offsetsMs
    for (const offset of Object.values(offsets)) assert.equal(typeof offset, 'number')
    assert.ok(offsets.requestBodyEnd <= offsets.serviceClose)
    assert.ok(offsets.serviceStart <= offsets.serviceClose)
    assert.ok(offsets.serviceClose <= offsets.proposalEnumerationStart)
    assert.ok(offsets.proposalEnumerationStart <= offsets.proposalEnumerationEnd)
    assert.equal(received.admissions.length, 1)
    const admission = received.admissions[0]
    assert.equal(admission.revision, revision)
    assert.equal(admission.outcome, 'admitted')
    assert.ok(admission.startMs >= offsets.proposalEnumerationEnd)
    assert.ok(admission.endMs - admission.startMs >= 30, 'must include the delayed admission')
    assert.ok(received.completedMs >= admission.endMs)

    assert.equal(await repository.head(project), sharedHead)
    assert.deepEqual(admitted.map(item => ({
      project: item.project, daemonId: item.daemonId, branch: item.branch, revision: item.revision,
    })), [{ project, daemonId, branch: 'work', revision }])

    // Admission refusal must still leave Git's successful wire result intact.
    refuseAdmission = true
    const refused = await git(checkout, ['push', remote, `HEAD:${ref.replace('/work/', '/refused/')}`])
    assert.match(`${refused.stdout}\n${refused.stderr}`, /SubmittedToBuildQueue/)
    assert.equal(completionLines.length, 5)
    const failedAdmission = completionLines[4]
    assert.equal(failedAdmission.status, 200)
    assert.equal(failedAdmission.admissions[0].outcome, 'error')
    assert.ok(failedAdmission.admissions[0].endMs - failedAdmission.admissions[0].startMs >= 30)
    assert.match(outcomes.at(-1).error.message, /admission refused by test/)
    assert.equal(admitted.length, 1)

    const unauthorized = await fetch(`http://127.0.0.1:${server.address().port}/git/${project}/git-receive-pack`, { method: 'POST', body: '0000' })
    assert.equal(unauthorized.status, 401)
    assert.equal(await unauthorized.text(), 'daemon credentials required')
    assert.equal(completionLines.length, 6)
    assert.equal(completionLines[5].offsetsMs.serviceStart, null)
    assert.deepEqual(completionLines[5].revisions, [])
  } finally {
    console.info = originalInfo
    if (server) {
      const closed = new Promise(resolve => server.close(resolve))
      server.closeAllConnections()
      await closed
    }
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
