import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'

import { startServer, stopServer, unusedPort } from '../server/lib/unified-server-test-harness.mjs'
import { HAVE_NATS, NEED_NATS, startTestBroker } from '../server/lib/test-support/broker.mjs'
import { helloAndWelcome, openDaemonSocket } from '../server/lib/test-support/broker-daemon.mjs'
import { createMachineRpc } from './machine-rpc.mjs'
import { parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'
import { gitDaemonNamespace } from '../shared/history-seed-ref.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'

function sourceWatcher() {
  const watcher = new EventEmitter()
  watcher.watch = (_root, onChange) => {
    watcher.change = onChange
    return watcher
  }
  watcher.close = async () => {}
  return watcher
}

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })

/**
 * One sequential end-to-end, fifteen phases, one phase per `test()`.
 *
 * It was one `test()` with a 360s budget over all fifteen. That is what let four
 * separate faults hide behind each other: the run died at phase nine on a ref
 * nothing had written since 2026-08-21, so phases ten to fifteen had not run at
 * all, and each fix revealed the next fault rather than a green run. The whole
 * file also failed as a unit -- in a concurrent suite run it blew the 360s while
 * every phase had actually completed its work.
 *
 * Split, each phase carries its own clock and its own failure, and a fault in
 * one names itself instead of being reported as the file timing out.
 *
 * This is NOT fifteen independent tests. It is one story: the phases share a
 * fixture and depend on the state their predecessors left, they run in order in
 * one process, and a failure stops the rest -- reported as skipped, naming the
 * phase that failed, so a hole is never mistaken for a pass.
 */
let failedPhase = null

// Each phase polls the server for up to 120s -- that deadline is the phase's
// own, below. The budget must exceed it plus that phase's setup, or the clock
// would fire on a phase still legitimately waiting for a build.
const PHASE_TIMEOUT_MS = 180_000

function phase(name, body, timeout = PHASE_TIMEOUT_MS) {
  // No broker, no daemon link: every phase is skipped, saying so, as the
  // broker wire tests are (NEED_NATS).
  test(name, { timeout, ...NEED_NATS }, async t => {
    if (failedPhase) {
      t.skip(`not run: "${failedPhase}" failed`)
      return
    }
    try {
      await body()
    } catch (error) {
      failedPhase = name
      error.message = `${name}: ${error.message}\n${server?.output?.() || ''}`
      throw error
    }
  })
}

let root
let checkout
let projectsDir
let fleetDb
let peerCheckout
let previousTls
let previousGitTls
let port
let base
let broker
let serverEnv
const daemons = new Map()

// A daemon's end of the broker link, as bin/fleet-daemon.mjs has it: hello,
// then source-proposal-admit for each proposal its manager pushes.
// The server's Git URL for `name` with a daemon's credential. The daemon
// builds its credential into the push URL and never stores it on a remote,
// so a test reading the server's refs supplies one the same way.
async function serverGitUrl(name, machineId) {
  const url = new URL(`/git/${name}`, base)
  url.username = gitDaemonNamespace((await admittingDaemon(machineId)).daemonId)
  url.password = 'fixture-token'
  return url.toString()
}

async function admittingDaemon(machineId) {
  if (daemons.has(machineId)) return daemons.get(machineId)
  const socket = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir: root, machineId, envName: 'wire-test' })
  const rpc = createMachineRpc({ sendMsg: message => socket.send(message), log: { info() {}, warn() {}, error() {} } })
  socket.on('message', raw => rpc.handleReply(JSON.parse(String(raw))))
  await helloAndWelcome(socket, { machineId, envName: 'wire-test' })
  const daemon = {
    daemonId: `${machineId}:wire-test`,
    socket,
    admit: async ({ project, revision, proposalRef, forceRebuild = false, explicitOperation, teaching }) => {
      const admitted = await rpc.requestWithReply({ type: 'source-proposal-admit', project, revision, ref: proposalRef, retry_terminal: forceRebuild,
        ...(explicitOperation ? { explicitOperation, teaching } : {}) }, { timeoutMs: 60_000 })
      if (!admitted?.ok) throw new Error(`${project}: server did not confirm proposal admission: ${JSON.stringify(admitted)}`)
    },
  }
  daemons.set(machineId, daemon)
  return daemon
}
const project = 'git-visible-paper'
const remoteProject = 'remote-visible-paper'

let server
let manager
let peerManager
let remoteManager
let watcher
let peerWatcher
let remoteWatcher
let restartedWatcher

let authorRevision
let submission
let projectView
let buildView
let manifest
let pageInfo
let pageResponse
let fetchedRef
let editedProject
let editedBuild
let editedPageResponse
let burstProject
let burstPageResponse
let peerProject
let peerPageResponse
let externalRemote
let externalSeed
let externalPeer
let remoteSourceDir
let remoteBranch
let remoteInitialSubmission
let remoteInitialProject
let remoteEditedProject
let remotePageResponse
let remoteFetchedRef
let remoteProposalPattern
let remoteProposalsBeforeConflict
let withheld
let heldProject
let conflictingRemoteRevision
let heldPageResponse
let resolvedSubmission
let resolvedProject
let resolvedPageResponse
let queuePath
let readQueueRow
let durableResolutionRow
let restartedProject
let restartedPageResponse
let restartedRows

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'tlda-new-project-git-visible-'))
  checkout = join(root, 'checkout')
  projectsDir = join(root, 'projects')
  fleetDb = join(root, 'fleet.db')
  peerCheckout = join(root, 'peer-checkout')
  port = await unusedPort()
  // The server's own config, not the person's, from a real broker: a daemon
  // reaches the server only through it, and a pushed proposal is admitted
  // only when its daemon asks (source-proposal-admit, as bin/fleet-daemon.mjs
  // does). No TLS pair, so the server serves plain HTTP on every machine; the
  // URL is taken from what it announces.
  if (!HAVE_NATS) return
  broker = await startTestBroker(root)
  serverEnv = { ...broker.serverEnv, TLDA_ENV: 'wire-test', TLDA_TLS_CERT: join(root, 'no-cert.pem'), TLDA_TLS_KEY: join(root, 'no-key.pem') }
  previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  previousGitTls = process.env.GIT_SSL_NO_VERIFY
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  process.env.GIT_SSL_NO_VERIFY = '1'
})

after(async () => {
  await remoteManager?.closeAll()
  await peerManager?.closeAll()
  await manager?.closeAll()
  await stopServer(server)
  for (const daemon of daemons.values()) await daemon.socket.close()
  broker?.stop()
  rmSync(root, { recursive: true, force: true })
  if (previousTls == null) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls
  if (previousGitTls == null) delete process.env.GIT_SSL_NO_VERIFY
  else process.env.GIT_SSL_NO_VERIFY = previousGitTls
})

phase('fixture setup', async () => {
  mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'README.md'), '# Git-visible paper\n\nRendered through the daemon Git remote.\n')
  await git(checkout, ['add', 'README.md'])
  await git(checkout, ['commit', '-m', 'author working copy'])
  authorRevision = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()
})

phase('server startup', async () => {
  server = await startServer({ port, projectsDir, fleetDb, env: serverEnv })
  base = server.origin
})

phase('project creation', async () => {
  const createdResponse = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project, name: project, title: 'Git-visible paper', mainFile: 'README.md', format: 'markdown' }),
  })
  assert.equal(createdResponse.status, 201, await createdResponse.text())
})

phase('daemon Git manager setup', async () => {
  watcher = sourceWatcher()
  manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: (await admittingDaemon('gitvisible')).daemonId, onProposalSubmitted: (await admittingDaemon('gitvisible')).admit, server: base,
    token: 'fixture-token',
    watch: watcher.watch, quietMs: 10, log: { info() {}, warn() {}, error() {} },
  })
  manager.bindSource(project, checkout)
  await manager.sync([{ name: project, mainFile: 'README.md' }])
  // What `project link` does, at bin/fleet-daemon.mjs:847. Without it the
  // checkout stays on `main`: an explicit submit still works, because that path
  // is not gated, but every watcher-driven settle is refused not-on-work-branch
  // and the project's revision never moves off the first submission. That is
  // the convergence this test goes on to assert.
  await manager.standOnWorkBranch(project)
})

phase('ordinary Git submission', async () => {
  submission = await manager.submit(project, { explicitOperation: 'edit' })
  assert.equal(submission.status, 'SubmittedToBuildQueue')
})

phase('build fixed point', async () => {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    projectView = await fetch(`${base}/api/projects/${project}`).then(response => response.json())
    buildView = await fetch(`${base}/api/projects/${project}/build/status`).then(response => response.json())
    if (projectView.buildStatus === 'success' && projectView.sourceRevision === submission.revision) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(projectView.buildStatus, 'success', JSON.stringify({ projectView, buildView, server: server.output() }))
  assert.equal(projectView.sourceRevision, submission.revision)
  assert.equal(projectView.pages, 1)
})

phase('document manifest', async () => {
  manifest = await fetch(`${base}/docs/manifest.json`).then(response => response.json())
  assert.deepEqual(manifest.documents[project], {
    name: 'Git-visible paper', pages: 1, format: 'markdown',
    createdAt: projectView.createdAt, lastBuild: projectView.lastBuild, autoSync: true,
  })
})

phase('page info', async () => {
  pageInfo = await fetch(`${base}/docs/${project}/page-info.json`).then(response => response.json())
  assert.equal(pageInfo.length, 1)
  assert.equal(pageInfo[0].file, 'index.html')
  assert.equal(pageInfo[0].source.file, 'README.md')
})

phase('rendered page', async () => {
  pageResponse = await fetch(`${base}/docs/${project}/index.html`)
  assert.equal(pageResponse.status, 200)
  assert.match(await pageResponse.text(), /Rendered through the daemon Git remote/)

  assert.equal((await git(checkout, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim(), `tlda/${project}`)
  // The work branch holds the full settled tree and the revision is its
  // closure (28c341f66): the branch is at the build tree the revision names.
  assert.equal((await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim(), submission.buildTree)
  assert.equal(parseBuildTreeTrailer((await git(checkout, ['log', '-1', '--format=%B', submission.revision])).stdout), submission.buildTree)
  assert.equal(submission.buildTree, authorRevision, 'the link keeps the author\'s own commit; it no longer rewrites the branch to the closure (458f97c6f)')
  // `refs/tlda/applied/<binding>` used to be the answer here. Nothing writes it
  // any more — git-project-sync says so where it declines to export the name,
  // "publishing the name invites a reader that would be reading a fossil". The
  // guarantee this line holds is unchanged: after headChanged, the accepted
  // revision is reachable from the person's checkout. That ref is the parked
  // one, and it is the ref the parking tests assert too.
  fetchedRef = `refs/tlda/fetched/${project}`
  await manager.headChanged(project, submission.revision)
  assert.equal((await git(checkout, ['rev-parse', fetchedRef])).stdout.trim(), submission.revision)
})

phase('local edit convergence', async () => {
  writeFileSync(join(checkout, 'README.md'), '# Git-visible paper\n\nVisible after a later local edit.\n')
  watcher.change('change', 'README.md')
  const editDeadline = Date.now() + 120_000
  while (Date.now() < editDeadline) {
    editedProject = await fetch(`${base}/api/projects/${project}`).then(response => response.json())
    editedBuild = await fetch(`${base}/api/projects/${project}/build/status`).then(response => response.json())
    if (editedProject.buildStatus === 'success' && editedProject.sourceRevision !== submission.revision) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(editedProject.buildStatus, 'success', JSON.stringify({ editedProject, editedBuild, server: server.output() }))
  assert.notEqual(editedProject.sourceRevision, submission.revision)
  assert.equal(editedProject.acceptSeq, 2)
  assert.equal(editedBuild.sourceRevision, editedProject.sourceRevision)
  editedPageResponse = await fetch(`${base}/docs/${project}/index.html`)
  assert.equal(editedPageResponse.status, 200)
  assert.match(await editedPageResponse.text(), /Visible after a later local edit/)
  await manager.headChanged(project, editedProject.sourceRevision)
  assert.equal((await git(checkout, ['rev-parse', fetchedRef])).stdout.trim(), editedProject.sourceRevision)
  assert.match(readFileSync(join(checkout, 'README.md'), 'utf8'), /Visible after a later local edit/)
})

phase('local edit burst convergence', async () => {
  for (const content of ['burst one', 'burst two', 'burst settled']) {
    writeFileSync(join(checkout, 'README.md'), `# Git-visible paper\n\n${content}.\n`)
    watcher.change('change', 'README.md')
  }
  const burstDeadline = Date.now() + 120_000
  while (Date.now() < burstDeadline) {
    burstProject = await fetch(`${base}/api/projects/${project}`).then(response => response.json())
    if (burstProject.buildStatus === 'success' && burstProject.acceptSeq === 3) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(burstProject.buildStatus, 'success', JSON.stringify({ burstProject, server: server.output() }))
  assert.equal(burstProject.acceptSeq, 3, 'one settled burst must publish one new accepted revision')
  burstPageResponse = await fetch(`${base}/docs/${project}/index.html`)
  assert.equal(burstPageResponse.status, 200)
  assert.match(await burstPageResponse.text(), /burst settled/)
  await manager.headChanged(project, burstProject.sourceRevision)
  assert.equal((await git(checkout, ['rev-parse', fetchedRef])).stdout.trim(), burstProject.sourceRevision)
})

phase('cross-daemon accepted head convergence', async () => {
  mkdirSync(peerCheckout)
  await git(peerCheckout, ['init', '-b', 'main'])
  await git(peerCheckout, ['config', 'user.name', 'peer fixture'])
  await git(peerCheckout, ['config', 'user.email', 'peer@example.test'])
  const peerRemote = new URL(`/git/${project}`, base)
  peerRemote.username = gitDaemonNamespace((await admittingDaemon('peer')).daemonId)
  peerRemote.password = 'fixture-token'
  await git(peerCheckout, ['remote', 'add', 'tlda', peerRemote.toString()])
  await git(peerCheckout, ['fetch', '--no-tags', 'tlda', `+refs/tlda/source/${project}:refs/tlda/fetched/${project}`])
  await git(peerCheckout, ['checkout', '-B', 'main', `refs/tlda/fetched/${project}`])
  peerWatcher = sourceWatcher()
  peerManager = createGitSyncManager({
    bindingsFile: join(root, 'peer-bindings.json'), daemonId: (await admittingDaemon('peer')).daemonId, onProposalSubmitted: (await admittingDaemon('peer')).admit, server: base,
    token: 'fixture-token', watch: () => peerWatcher, quietMs: 10,
    log: { info() {}, warn() {}, error() {} },
  })
  peerManager.bindSource(project, peerCheckout)
  await peerManager.sync([{ name: project, mainFile: 'README.md' }])
  writeFileSync(join(peerCheckout, 'README.md'), '# Git-visible paper\n\nAccepted from the peer daemon.\n')
  const peerSubmission = await peerManager.submit(project, { explicitOperation: 'edit' })
  assert.equal(peerSubmission.status, 'SubmittedToBuildQueue')
  const peerDeadline = Date.now() + 120_000
  while (Date.now() < peerDeadline) {
    peerProject = await fetch(`${base}/api/projects/${project}`).then(response => response.json())
    if (peerProject.buildStatus === 'success' && peerProject.sourceRevision === peerSubmission.revision) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(peerProject.acceptSeq, 4, JSON.stringify({ peerProject, server: server.output() }))
  const proposalsBefore = (await git(checkout, ['ls-remote', await serverGitUrl(project, 'gitvisible'), `refs/tlda/proposals/${gitDaemonNamespace((await admittingDaemon('gitvisible')).daemonId)}/*`])).stdout
  await manager.headChanged(project, peerProject.sourceRevision)
  assert.equal((await git(checkout, ['rev-parse', fetchedRef])).stdout.trim(), peerProject.sourceRevision)
  assert.match(readFileSync(join(checkout, 'README.md'), 'utf8'), /Accepted from the peer daemon/)
  await new Promise(resolve => setTimeout(resolve, 50))
  const proposalsAfter = (await git(checkout, ['ls-remote', await serverGitUrl(project, 'gitvisible'), `refs/tlda/proposals/${gitDaemonNamespace((await admittingDaemon('gitvisible')).daemonId)}/*`])).stdout
  assert.equal(proposalsAfter, proposalsBefore, 'applying an accepted peer head must not submit feedback work')
  peerPageResponse = await fetch(`${base}/docs/${project}/index.html`)
  assert.equal(peerPageResponse.status, 200)
  assert.match(await peerPageResponse.text(), /Accepted from the peer daemon/)
})

// This phase encloses two independent 120s build polls plus clone, link,
// submission, external-remote edit, and fetch work.
phase('remote-backed edit convergence', async () => {
  externalRemote = join(root, 'external.git')
  externalSeed = join(root, 'external-seed')
  externalPeer = join(root, 'external-peer')
  await git(root, ['init', '--bare', externalRemote])
  await git(externalRemote, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await git(root, ['init', '-b', 'main', externalSeed])
  await git(externalSeed, ['config', 'user.name', 'remote fixture'])
  await git(externalSeed, ['config', 'user.email', 'remote@example.test'])
  writeFileSync(join(externalSeed, 'README.md'), '# Remote-visible paper\n\nInitial remote bytes.\n')
  await git(externalSeed, ['add', 'README.md'])
  await git(externalSeed, ['commit', '-m', 'initial remote'])
  await git(externalSeed, ['remote', 'add', 'origin', externalRemote])
  await git(externalSeed, ['push', 'origin', 'main'])
  const remoteCreated = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: remoteProject, title: 'Remote-visible paper', mainFile: 'README.md', format: 'markdown' }),
  })
  assert.equal(remoteCreated.status, 201, await remoteCreated.text())
  remoteWatcher = sourceWatcher()
  // The manager's own record of its settles, which the wait below reads.
  const remoteLog = []
  const record = line => { remoteLog.push(String(line)) }
  remoteManager = createGitSyncManager({
    bindingsFile: join(root, 'remote-bindings.json'), daemonId: (await admittingDaemon('remote')).daemonId, onProposalSubmitted: (await admittingDaemon('remote')).admit, server: base,
    token: 'fixture-token',
    watch: () => remoteWatcher, quietMs: 10, log: { info: record, warn: record, error: record },
  })
  // This was `remoteManager.prepareRemote(...)` until d201fbc7d, "Make project
  // link the sole creation path", which deleted it and `remoteCheckoutsRoot`
  // with it -- the daemon no longer clones anybody's remote for them. Nothing
  // replaced the method: the clone is the person's, and then they link it.
  //
  // So the clone happens here, and the binding carries exactly what
  // prepareRemote used to return. That is what still drives the mechanism --
  // `start()` builds the remote bridge from `item.remote` and `item.branch`,
  // both of which survive. Only the helper that produced them is gone.
  remoteSourceDir = join(root, 'remote-checkouts', remoteProject)
  mkdirSync(join(root, 'remote-checkouts'), { recursive: true })
  await execFile('git', ['clone', '--', externalRemote, remoteSourceDir], { encoding: 'utf8', timeout: 180_000 })
  await git(remoteSourceDir, ['config', 'user.name', 'tlda remote source daemon'])
  await git(remoteSourceDir, ['config', 'user.email', 'tlda@local'])
  remoteBranch = (await git(remoteSourceDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
  // `remote` is a remote NAME, not a URL: createRemoteGitBridge defaults it to
  // 'origin' and uses it as one throughout — `refs/remotes/${remote}/${branch}`,
  // `.list({names:[remote]})`, `.pull(remote, branch)`. The clone above created
  // `origin`, so that is the name. prepareRemote used to return the URL in this
  // field, which builds the refspec `refs/remotes//tmp/.../external.git/main`
  // and makes `git fetch` exit `invalid refspec` every time.
  remoteManager.bindSource(remoteProject, remoteSourceDir, {
    kind: 'git', remote: 'origin', branch: remoteBranch, pollSeconds: 15,
  })
  await remoteManager.sync([{ name: remoteProject, mainFile: 'README.md' }])
  // sync()'s first poll observes the external remote's head and, through
  // onRemoteSettled, opens a settle of the checkout that runs after the edit
  // cluster's quiet period. Let it run before the work branch is stood on,
  // where it refuses and publishes nothing. Standing first left that settle and
  // the explicit submit below racing to publish the same revision: on a loaded
  // machine the settle won and the explicit submit read already-submitted.
  const observationSettled = () => {
    const opened = remoteLog.findIndex(line => line.startsWith(`${remoteProject}: settle via watch`))
    return opened >= 0 && remoteLog.slice(opened + 1).some(line => line.startsWith(`${remoteProject}: settle cycle `) && line.includes(' outcome='))
  }
  const observationDeadline = Date.now() + 30_000
  while (!observationSettled() && Date.now() < observationDeadline) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(observationSettled(), `the settle the first remote observation opened did not run within 30s; the manager logged: ${JSON.stringify(remoteLog)}`)
  await remoteManager.standOnWorkBranch(remoteProject)
  remoteInitialSubmission = await remoteManager.submit(remoteProject, { explicitOperation: 'edit' })
  assert.equal(remoteInitialSubmission.status, 'SubmittedToBuildQueue')
  const remoteInitialDeadline = Date.now() + 120_000
  while (Date.now() < remoteInitialDeadline) {
    remoteInitialProject = await fetch(`${base}/api/projects/${remoteProject}`).then(response => response.json())
    if (remoteInitialProject.buildStatus === 'success' && remoteInitialProject.sourceRevision === remoteInitialSubmission.revision) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(remoteInitialProject.acceptSeq, peerProject.acceptSeq + 1, JSON.stringify({ remoteInitialProject, server: server.output() }))
  await remoteManager.headChanged(remoteProject, remoteInitialProject.sourceRevision)
  assert.equal((await git(externalRemote, ['rev-parse', 'refs/heads/main'])).stdout.trim(), remoteInitialProject.sourceRevision)

  await git(root, ['clone', '-b', 'main', externalRemote, externalPeer])
  await git(externalPeer, ['config', 'user.name', 'remote human'])
  await git(externalPeer, ['config', 'user.email', 'remote-human@example.test'])
  writeFileSync(join(externalPeer, 'README.md'), '# Remote-visible paper\n\nEdit arriving from the external remote.\n')
  await git(externalPeer, ['add', 'README.md'])
  await git(externalPeer, ['commit', '-m', 'external remote edit'])
  await git(externalPeer, ['push', 'origin', 'main'])
  await remoteManager.pollRemote(remoteProject)
  const remoteEditDeadline = Date.now() + 120_000
  while (Date.now() < remoteEditDeadline) {
    remoteEditedProject = await fetch(`${base}/api/projects/${remoteProject}`).then(response => response.json())
    if (remoteEditedProject.buildStatus === 'success' && remoteEditedProject.acceptSeq === remoteInitialProject.acceptSeq + 1) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(remoteEditedProject.buildStatus, 'success', JSON.stringify({ remoteEditedProject, server: server.output() }))
  await remoteManager.headChanged(remoteProject, remoteEditedProject.sourceRevision)
  assert.equal((await git(externalRemote, ['rev-parse', 'refs/heads/main'])).stdout.trim(), remoteEditedProject.sourceRevision)
  assert.match(readFileSync(join(remoteSourceDir, 'README.md'), 'utf8'), /Edit arriving from the external remote/)
  remotePageResponse = await fetch(`${base}/docs/${remoteProject}/index.html`)
  assert.equal(remotePageResponse.status, 200)
  assert.match(await remotePageResponse.text(), /Edit arriving from the external remote/)
}, 480_000)

phase('divergent edit withholding and resolution', async () => {
  // The parked ref, not the applied fossil — see the note at the first use.
  remoteFetchedRef = `refs/tlda/fetched/${remoteProject}`
  remoteProposalPattern = `refs/tlda/proposals/${gitDaemonNamespace((await admittingDaemon('remote')).daemonId)}/*`
  remoteProposalsBeforeConflict = (await git(remoteSourceDir, ['ls-remote', await serverGitUrl(remoteProject, 'remote'), remoteProposalPattern])).stdout
  writeFileSync(join(remoteSourceDir, 'README.md'), '# Remote-visible paper\n\nLocal conflicting side.\n')
  // Staged and committed by one git process. A separate `git add` left the
  // edit staged in the watched checkout until the commit; when that gap
  // passed the daemon's staged-index quiet period (a loaded machine), its
  // settle submitted the local side before the conflict existed, and the
  // proposal and accept-count assertions below failed.
  await git(remoteSourceDir, ['commit', '-m', 'local conflicting edit', '--', 'README.md'])

  await git(externalPeer, ['fetch', 'origin'])
  await git(externalPeer, ['checkout', '-B', 'main', 'origin/main'])
  writeFileSync(join(externalPeer, 'README.md'), '# Remote-visible paper\n\nRemote conflicting side.\n')
  await git(externalPeer, ['add', 'README.md'])
  await git(externalPeer, ['commit', '-m', 'remote conflicting edit'])
  conflictingRemoteRevision = (await git(externalPeer, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(externalPeer, ['push', 'origin', 'main'])
  withheld = await remoteManager.pollRemote(remoteProject)
  assert.deepEqual(withheld.conflicted, ['README.md'])
  assert.equal(withheld.status, 'conflicted')
  heldProject = await fetch(`${base}/api/projects/${remoteProject}`).then(response => response.json())
  assert.equal(heldProject.sourceRevision, remoteEditedProject.sourceRevision)
  assert.equal(heldProject.acceptSeq, remoteEditedProject.acceptSeq)
  assert.equal((await git(externalRemote, ['rev-parse', 'refs/heads/main'])).stdout.trim(), conflictingRemoteRevision)
  assert.match((await git(remoteSourceDir, ['status', '--porcelain'])).stdout, /^UU README\.md$/m)
  const remoteProposalsWhileHeld = (await git(remoteSourceDir, ['ls-remote', await serverGitUrl(remoteProject, 'remote'), remoteProposalPattern])).stdout
  assert.equal(remoteProposalsWhileHeld, remoteProposalsBeforeConflict, 'a conflict must not choose a side or submit work')
  heldPageResponse = await fetch(`${base}/docs/${remoteProject}/index.html`)
  assert.equal(heldPageResponse.status, 200)
  assert.match(await heldPageResponse.text(), /Edit arriving from the external remote/)

  writeFileSync(join(remoteSourceDir, 'README.md'), '# Remote-visible paper\n\nHuman resolved both sides.\n')
  // Resolving a merge means finishing it. `git add` alone leaves MERGE_HEAD in
  // place, and settle refuses while it is there — "a merge the PERSON started
  // is theirs to finish, and MERGE_HEAD is theirs too", which is its own
  // guarantee in git-project-mirror-unrelated. So a submit here answered
  // merge-in-progress, correctly, and the test had stopped half way through
  // what a person resolving a conflict actually does.
  // `-a` stages the resolution in the same process, for the reason above: a
  // settle opened by a staged gap would publish the resolution first and the
  // explicit submit below would read already-submitted.
  await git(remoteSourceDir, ['commit', '--no-edit', '-a'])
  resolvedSubmission = await remoteManager.submit(remoteProject, { explicitOperation: 'edit' })
  assert.equal(resolvedSubmission.status, 'SubmittedToBuildQueue')
  const resolutionDeadline = Date.now() + 120_000
  while (Date.now() < resolutionDeadline) {
    resolvedProject = await fetch(`${base}/api/projects/${remoteProject}`).then(response => response.json())
    if (resolvedProject.buildStatus === 'success' && resolvedProject.sourceRevision === resolvedSubmission.revision) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(resolvedProject.acceptSeq, remoteEditedProject.acceptSeq + 1, JSON.stringify({ resolvedProject, server: server.output() }))
  await remoteManager.headChanged(remoteProject, resolvedProject.sourceRevision)
  assert.equal((await git(remoteSourceDir, ['rev-parse', remoteFetchedRef])).stdout.trim(), resolvedProject.sourceRevision)
  assert.equal((await git(externalRemote, ['rev-parse', 'refs/heads/main'])).stdout.trim(), resolvedProject.sourceRevision)
  assert.match(readFileSync(join(remoteSourceDir, 'README.md'), 'utf8'), /Human resolved both sides/)
  resolvedPageResponse = await fetch(`${base}/docs/${remoteProject}/index.html`)
  assert.equal(resolvedPageResponse.status, 200)
  assert.match(await resolvedPageResponse.text(), /Human resolved both sides/)
})

phase('daemon and server restart convergence', async () => {
  queuePath = join(projectsDir, '.build-queue.sqlite')
  readQueueRow = revision => {
    const db = new Database(queuePath, { readonly: true })
    try {
      return db.prepare('SELECT id, revision, priority, fractional_priority, started_once, state FROM build_submissions WHERE revision = ?').get(revision)
    } finally {
      db.close()
    }
  }
  durableResolutionRow = readQueueRow(resolvedProject.sourceRevision)
  assert.equal(durableResolutionRow.state, 'complete')
  await remoteManager.closeAll()
  remoteManager = null
  await peerManager.closeAll()
  peerManager = null
  await manager.closeAll()
  manager = null
  await stopServer(server)
  server = null
  server = await startServer({ port, projectsDir, fleetDb, env: serverEnv })
  base = server.origin
  assert.deepEqual(readQueueRow(resolvedProject.sourceRevision), durableResolutionRow, 'restart must not rotate or duplicate completed work')

  restartedWatcher = sourceWatcher()
  remoteManager = createGitSyncManager({
    bindingsFile: join(root, 'remote-bindings.json'), daemonId: (await admittingDaemon('remote')).daemonId, onProposalSubmitted: (await admittingDaemon('remote')).admit, server: base,
    token: 'fixture-token',
    watch: () => restartedWatcher, quietMs: 10, log: { info() {}, warn() {}, error() {} },
  })
  await remoteManager.sync([{ name: remoteProject, mainFile: 'README.md' }])
  await git(externalPeer, ['fetch', 'origin'])
  await git(externalPeer, ['checkout', '-B', 'main', 'origin/main'])
  writeFileSync(join(externalPeer, 'README.md'), '# Remote-visible paper\n\nVisible after daemon and server restart.\n')
  await git(externalPeer, ['add', 'README.md'])
  await git(externalPeer, ['commit', '-m', 'post-restart external edit'])
  await git(externalPeer, ['push', 'origin', 'main'])
  await remoteManager.pollRemote(remoteProject)
  const restartDeadline = Date.now() + 120_000
  while (Date.now() < restartDeadline) {
    restartedProject = await fetch(`${base}/api/projects/${remoteProject}`).then(response => response.json())
    if (restartedProject.buildStatus === 'success' && restartedProject.acceptSeq === resolvedProject.acceptSeq + 1) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(restartedProject.buildStatus, 'success', JSON.stringify({ restartedProject, server: server.output() }))
  await remoteManager.headChanged(remoteProject, restartedProject.sourceRevision)
  assert.equal((await git(remoteSourceDir, ['rev-parse', remoteFetchedRef])).stdout.trim(), restartedProject.sourceRevision)
  assert.match(readFileSync(join(remoteSourceDir, 'README.md'), 'utf8'), /Visible after daemon and server restart/)
  assert.equal((await git(externalRemote, ['rev-parse', 'refs/heads/main'])).stdout.trim(), restartedProject.sourceRevision)
  const restartedRowsDb = new Database(queuePath, { readonly: true })
  restartedRows = restartedRowsDb.prepare('SELECT revision, COUNT(*) AS count FROM build_submissions WHERE revision IN (?, ?) GROUP BY revision ORDER BY revision')
    .all(resolvedProject.sourceRevision, restartedProject.sourceRevision)
  restartedRowsDb.close()
  assert.deepEqual(restartedRows.map(row => row.count), [1, 1])
  restartedPageResponse = await fetch(`${base}/docs/${remoteProject}/index.html`)
  assert.equal(restartedPageResponse.status, 200)
  assert.match(await restartedPageResponse.text(), /Visible after daemon and server restart/)
  console.log(JSON.stringify({
    project: projectView,
    build: buildView,
    document: manifest.documents[project],
    page: pageInfo[0],
    renderedPage: { status: pageResponse.status, containsMarker: true },
    authorRevision,
    submittedRevision: submission.revision,
    editedProject,
    editedBuild,
    editedPage: { status: editedPageResponse.status, containsMarker: true },
    burstProject,
    burstPage: { status: burstPageResponse.status, containsLatestMarker: true },
    peerProject,
    peerPage: { status: peerPageResponse.status, containsPeerMarker: true },
    remoteInitialProject,
    remoteEditedProject,
    remotePage: { status: remotePageResponse.status, containsRemoteMarker: true },
    heldConflict: { status: withheld.status, remoteRevision: conflictingRemoteRevision, serverRevision: heldProject.sourceRevision },
    resolvedProject,
    resolvedPage: { status: resolvedPageResponse.status, containsResolvedMarker: true },
    restartedProject,
    restartedPage: { status: restartedPageResponse.status, containsRestartMarker: true },
    durableResolutionRow,
  }))
})
