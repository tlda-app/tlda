import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { unzipSync, zipSync } from 'fflate'

import { resolveQmdProjectRoots } from './class-publish-served.mjs'
import { classroomDeliveryCache, classroomDeliveryPath } from '../server/lib/classroom-delivery.mjs'
import { scaffoldCourseItem } from '../cli/lib/classroom-new.mjs'
import { acquireDestinationCheckoutLock, isPendingPublicationAhead } from '../cli/lib/publish-class-site.mjs'

const require = createRequire(import.meta.url)
const { classroomSubmissionMetadata } = require('../extensions/tlda-classroom-positron/src/classroom-upload.js')

const execFileAsync = promisify(execFile)
const SERVED_SCRIPT = fileURLToPath(new URL('./class-publish-served.mjs', import.meta.url))
const sha256 = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

test('resolveQmdProjectRoots filters non-QMD scratch/rehearsal roots and refuses when zero QMD roots exist', () => {
  const bindings = [
    {
      name: 'ordinary-sampling-ii-nov17',
      documentRoots: [
        'decks/ordinary-sampling-ii-nov17.qmd',
        'notes/scratch.md',
        { path: 'rehearsals/rehearsal-1.md' },
      ],
    },
  ]
  const { roots } = resolveQmdProjectRoots(bindings, 'ordinary-sampling-ii-nov17')
  assert.deepEqual([...roots], ['decks/ordinary-sampling-ii-nov17.qmd'])

  // Counterfactual: when only non-QMD files or zero roots exist, refuse explicitly
  assert.throws(
    () => resolveQmdProjectRoots([{ name: 'notes-only', documentRoots: ['notes/scratch.md'] }], 'notes-only'),
    /notes-only has no declared QMD roots/,
  )
  assert.throws(
    () => resolveQmdProjectRoots(bindings, 'missing-project'),
    /No existing book binding for missing-project/,
  )
})

test('acquireDestinationCheckoutLock serializes concurrent callers, recovers dead-PID locks, and reports active owner on timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-lock-test-'))
  try {
    execFileSync('git', ['init', '--quiet', '--initial-branch', 'main', root])
    const releaseFirst = await acquireDestinationCheckoutLock(root, { timeoutMs: 1000 })
    assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'lock lives in .git and never dirties working tree')

    await assert.rejects(
      acquireDestinationCheckoutLock(root, { timeoutMs: 250, pollMs: 50 }),
      new RegExp(`locked by another class-publish process \\(pid ${process.pid}`),
    )

    // Serialized handoff: releasing after 150ms lets waiting caller proceed
    setTimeout(() => { void releaseFirst() }, 150)
    const releaseSecond = await acquireDestinationCheckoutLock(root, { timeoutMs: 2000, pollMs: 50 })
    await releaseSecond()

    // Stale dead-PID recovery (PID 99999999 does not exist)
    const releaseDead = await acquireDestinationCheckoutLock(root, { timeoutMs: 1000, pid: 99999999 })
    const releaseRecovered = await acquireDestinationCheckoutLock(root, { timeoutMs: 1000, pollMs: 50 })
    await releaseRecovered()
    await releaseDead()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('class-publish-served end-to-end: auxiliary .md roots, --stage-only on dirty site, deck parity/strip, app redirects, and unpushed-commit recovery', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'served-publish-e2e-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))

  let deckHtml = '<!doctype html><html><head><title>Sampling II</title></head><body>'
    + '<!-- private author note chat#10647744 -->'
    + '<div class="reveal"><div class="slides">'
    + '<section id="california" class="slide level2"><h2>Causality in California?</h2>'
    + '<p><span class="agent-new">Draft prose</span></p>'
    + '<img src="plot.png" class="r-stretch quarto-figure-center">'
    + '<aside class="notes"><p>Speaker secret</p></aside>'
    + '<div class="discussion"><p>Internal discussion</p></div>'
    + '</section>'
    + '<section id="spare" class="slide level2 library"><h2>Library bank</h2></section>'
    + '</div></div></body></html>'

  let sourceRevision = null
  let documentRoots = [{ path: 'decks/ordinary-sampling-ii-nov17.qmd', format: 'qmd' }]
  let onInventory = () => {}
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/api/projects/ordinary-sampling-ii-nov17') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ name: 'ordinary-sampling-ii-nov17', documentRoots }))
      return
    }
    if (url.pathname === '/api/projects/ordinary-sampling-ii-nov17/published-tree') {
      onInventory()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        sourceRevision,
        files: [{
          path: 'decks/ordinary-sampling-ii-nov17.html',
          size: Buffer.byteLength(deckHtml, 'utf8'),
          sha256: sha256(deckHtml),
        }],
        homeworkInputs: [],
      }))
      return
    }
    if (url.pathname === '/docs/ordinary-sampling-ii-nov17/decks/ordinary-sampling-ii-nov17.html' && url.searchParams.get('_tldaPublishRaw') === '1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(deckHtml)
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  const configDir = join(scratch, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'machineId: test',
    'environments:',
    '  default: testing',
    '  values:',
    '    testing:',
    `      database: http://127.0.0.1:${port}`,
    `      store: http://127.0.0.1:${port}`,
    '      licenseKey: ""',
  ].join('\n'))
  // The book's source, whose committed `book.chapters` orders the posted book.
  const project = join(scratch, 'project')
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'main', project])
  writeFileSync(join(project, '_quarto.yml'), 'project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - decks/ordinary-sampling-ii-nov17.qmd\n')
  execFileSync('git', ['-C', project, 'add', '_quarto.yml'])
  execFileSync('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'book'])
  writeFileSync(join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    'ordinary-sampling-ii-nov17': {
      sourceDir: project,
      documentRoots: ['decks/ordinary-sampling-ii-nov17.qmd', 'notes/scratch.md'],
    },
  }))

  const bare = join(scratch, 'remote.git')
  const site = join(scratch, 'site')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch', 'main', bare])
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'main', site])
  git(site, 'config', 'user.name', 'Test')
  git(site, 'config', 'user.email', 'test@example.invalid')
  mkdirSync(join(site, 'static/book/decks'), { recursive: true })
  writeFileSync(join(site, 'app.html'), '<!doctype html><html><head><script>window.__TLDA_CONFIG__={"name":"test","pages":"files","basePath":"/"}</script></head><body></body></html>')
  writeFileSync(join(site, 'static/index.html'), '<!doctype html><html><head><title>Course</title></head><body>Landing</body></html>')
  writeFileSync(join(site, 'static/book/index.html'), '<!doctype html><html><head><title>Book</title></head><body>Book</body></html>')
  writeFileSync(join(site, 'static/book/tlda-manifest.json'), JSON.stringify({
    version: 1, kind: 'tlda',
    pages: [{ file: 'index.html' }, { file: 'decks/ordinary-sampling-ii-nov17.html', variant: 'slides' }],
  }))
  writeFileSync(join(site, 'manifest.json'), JSON.stringify({
    documents: { 'qtm285-book': { classroomCourseId: 'qtm285', pages: 2, pageFiles: [] } },
  }))
  git(site, 'add', '.')
  git(site, 'commit', '--quiet', '-m', 'initial site')
  git(site, 'remote', 'add', 'live', bare)
  git(site, 'push', '--quiet', '-u', 'live', 'main')

  // Outside a fleet writer context unless a step says otherwise, so a post is
  // never held for approval just because the suite runs inside an agent.
  const operatorEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !['FLEET_ID', 'FLEET_NAME', 'FLEET_HARNESS', 'FLEET_TMUX_SESSION', 'TMUX'].includes(key)))
  let runEnv = {}
  const runServed = async (...flags) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [SERVED_SCRIPT, site, 'live', 'refs/heads/main', bare, 'ordinary-sampling-ii-nov17', ...flags],
        {
          env: { ...operatorEnv, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing', TLDA_TOKEN_READ: 'test-token', ...runEnv },
        },
      )
      return { status: 0, stdout, stderr }
    } catch (error) {
      return { status: error.code ?? 1, stdout: error.stdout || '', stderr: error.stderr || '' }
    }
  }

  const matchingRoots = documentRoots
  documentRoots = [...matchingRoots, { path: 'decks/other.qmd', format: 'qmd' }]
  let fetchedMismatchedInventory = false
  onInventory = () => { fetchedMismatchedInventory = true }
  const mismatched = await runServed('--stage-only')
  assert.notEqual(mismatched.status, 0, mismatched.stdout + mismatched.stderr)
  assert.match(mismatched.stderr, /served QMD roots differ.*decks\/other\.qmd/)
  assert.equal(fetchedMismatchedInventory, false)
  documentRoots = matchingRoots
  onInventory = () => {}

  // 1. --stage-only succeeds even when destination checkout has local changes
  writeFileSync(join(site, 'dirty-local.txt'), 'in-progress local file')
  const staged = await runServed('--stage-only')
  assert.equal(staged.status, 0, staged.stdout + staged.stderr)
  const reviewDir = staged.stdout.match(/^Review checkout: (.+)$/m)?.[1]
  assert.ok(reviewDir && existsSync(reviewDir), staged.stdout)
  assert.equal(readFileSync(join(site, 'dirty-local.txt'), 'utf8'), 'in-progress local file')
  rmSync(join(site, 'dirty-local.txt'))

  const stagedDeck = readFileSync(join(reviewDir, 'static/book/decks/ordinary-sampling-ii-nov17.html'), 'utf8')
  assert.doesNotMatch(stagedDeck, /agent-new|Speaker secret|Internal discussion|private author note|\br-stretch\b/)
  assert.match(stagedDeck, /Draft prose/)
  assert.match(stagedDeck, /id="spare"[^>]*data-visibility="hidden"/)
  const stagedRedirect = readFileSync(join(reviewDir, 'app/book/decks/ordinary-sampling-ii-nov17.html'), 'utf8')
  assert.match(stagedRedirect, /location=static%2Fbook%2Fdecks%2Fordinary-sampling-ii-nov17\.html&amp;course=qtm285/)

  const receipt = stdout => JSON.parse(stdout.match(/^Staged publication review: (.+)$/m)[1])
  const reviewed = receipt(staged.stdout)
  const baseHead = git(bare, 'rev-parse', 'refs/heads/main')
  assert.deepEqual(reviewed.destination, { checkout: site, remote: 'live', url: bare, ref: 'refs/heads/main', remoteHead: baseHead, checkoutHead: baseHead })
  assert.deepEqual(reviewed.inputFiles, [{ path: 'decks/ordinary-sampling-ii-nov17.html', sha256: sha256(deckHtml) }])
  assert.equal(git(reviewDir, 'show', reviewed.tree + ':app/book/decks/ordinary-sampling-ii-nov17.html'), stagedRedirect.trim())
  assert.equal(git(reviewDir, 'show', reviewed.tree + ':static/book/decks/ordinary-sampling-ii-nov17.html'), stagedDeck.trim())
  assert.ok(reviewed.changes.some(change => change.path === 'manifest.json'))
  assert.equal(git(site, 'rev-parse', 'HEAD'), baseHead)

  // The input can change while the reader metadata and public pages are
  // being prepared, after the original fetch/recheck already succeeded.
  function staleEvidence(result, message) {
    const prefix = 'class-publish: ' + message + ' '
    const line = result.stderr.split('\n').find(line => line.startsWith(prefix + '{'))
    assert.ok(line, result.stderr)
    const evidence = JSON.parse(line.slice(prefix.length))
    assert.equal(evidence.producer, 'class-publish-served --stage-only')
    assert.equal(new Date(evidence.priorObservedAt).toISOString(), evidence.priorObservedAt)
    assert.equal(new Date(evidence.observedAt).toISOString(), evidence.observedAt)
    assert.ok(evidence.priorObservedAt <= evidence.observedAt)
    assert.doesNotMatch(line, /test-token|https?:|Speaker secret|private author note/)
    return evidence
  }
  const inventoryDigest = html => sha256(JSON.stringify({
    files: [`decks/ordinary-sampling-ii-nov17.html:${sha256(html)}`], homeworkInputs: [],
  }))
  const priorInputs = inventoryDigest(deckHtml)
  let reads = 0
  onInventory = () => {
    if (++reads === 3) {
      deckHtml += '\n'
      sourceRevision = sha256('new source')
    }
  }
  const stale = await runServed('--stage-only')
  assert.notEqual(stale.status, 0)
  const inputEvidence = staleEvidence(stale, 'The served inputs changed during staging.')
  assert.deepEqual(inputEvidence.before, { sourceRevision: null, files: 1, homeworkInputs: 0, fingerprintSha256: priorInputs })
  assert.deepEqual(inputEvidence.after, { sourceRevision, files: 1, homeworkInputs: 0, fingerprintSha256: inventoryDigest(deckHtml) })
  assert.doesNotMatch(stale.stdout, /^Staged publication review:/m)
  onInventory = () => {}
  const newInput = await runServed('--stage-only')
  assert.equal(newInput.status, 0, newInput.stderr)
  assert.notDeepEqual(receipt(newInput.stdout).inputFiles, reviewed.inputFiles)

  // A revision-only change still refuses the review. A malformed revision
  // received from the inventory must not copy a URL or credentials to stderr.
  const priorRevision = sourceRevision
  reads = 0
  onInventory = () => { if (++reads === 3) sourceRevision = 'https://example.invalid/sensitive-placeholder' }
  const changedRevision = await runServed('--stage-only')
  assert.notEqual(changedRevision.status, 0)
  assert.doesNotMatch(changedRevision.stdout, /^Staged publication review:/m)
  const redacted = staleEvidence(changedRevision, 'The served inputs changed during staging.')
  assert.equal(redacted.before.sourceRevision, priorRevision)
  assert.equal(redacted.after.sourceRevision, '[redacted]')
  assert.equal(redacted.before.fingerprintSha256, redacted.after.fingerprintSha256)
  sourceRevision = priorRevision

  reads = 0
  onInventory = () => {
    if (++reads === 3) git(site, 'config', 'branch.main.merge', 'refs/heads/other')
  }
  const changedRef = await runServed('--stage-only')
  assert.notEqual(changedRef.status, 0)
  const destinationEvidence = staleEvidence(changedRef, 'The destination ref changed during staging.')
  assert.deepEqual(destinationEvidence.before, { requestedRef: 'refs/heads/main', remoteHead: baseHead, checkoutHead: baseHead })
  assert.deepEqual(destinationEvidence.after, { configuredRef: 'refs/heads/other', remoteHead: baseHead, reviewHead: baseHead })
  assert.doesNotMatch(changedRef.stdout, /^Staged publication review:/m)
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), baseHead)
  for (const [value, expected] of [[null, null], ['https://example.invalid/sensitive-placeholder', '[redacted]']]) {
    reads = 0
    onInventory = () => {
      if (++reads !== 3) return
      if (value === null) git(site, 'config', '--unset', 'branch.main.merge')
      else git(site, 'config', 'branch.main.merge', value)
    }
    const unavailable = await runServed('--stage-only')
    assert.notEqual(unavailable.status, 0)
    assert.doesNotMatch(unavailable.stdout, /^Staged publication review:/m)
    assert.doesNotMatch(unavailable.stderr, /sensitive-placeholder/)
    assert.equal(staleEvidence(unavailable, 'The destination ref changed during staging.').after.configuredRef, expected)
  }
  git(site, 'config', 'branch.main.merge', 'refs/heads/main')
  onInventory = () => {}

  // 2. Simulate transient push failure: commit locally (`Post served ...`), pre-receive hook fails push
  const hook = join(bare, 'hooks/pre-receive')
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const failedPush = await runServed()
  assert.notEqual(failedPush.status, 0, 'push failure must report error')
  const localCommit = git(site, 'rev-parse', 'HEAD')
  const remoteBefore = git(bare, 'rev-parse', 'refs/heads/main')
  assert.notEqual(localCommit, remoteBefore, 'commit landed locally before push failed')
  assert.equal(isPendingPublicationAhead(site, remoteBefore, localCommit), true)

  // With no new local changes, this pending commit would still affect the
  // remote. A diff against the review checkout's HEAD alone misses all of it.
  const pending = await runServed('--stage-only')
  assert.equal(pending.status, 0, pending.stderr)
  const pendingReview = receipt(pending.stdout)
  assert.equal(pendingReview.destination.remoteHead, remoteBefore)
  assert.equal(pendingReview.destination.checkoutHead, localCommit)
  assert.ok(pendingReview.changes.some(change => change.path === 'static/book/decks/ordinary-sampling-ii-nov17.html'))
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), remoteBefore)

  // 3. Remove hook and retry: unpushed commit fast-forwards cleanly without wedging
  rmSync(hook)
  const recovered = await runServed()
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr)
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), localCommit, 'remote fast-forwarded to pending publication commit')

  // An agent's post waits for approval only on a protected site. With no
  // protectedSites setting every agent post is held; a listed push URL is
  // held; an unlisted one posts straight through. A held post never reaches
  // the push: here no fleet review service answers, so it stops before it.
  const serverYaml = join(configDir, 'server.yaml')
  let revision = 0
  const agentPost = async () => {
    deckHtml = deckHtml.replace(/(<h2>Causality in California\?)(?: r\d+)?<\/h2>/, `$1 r${++revision}</h2>`)
    const remote = git(bare, 'rev-parse', 'refs/heads/main')
    runEnv = { FLEET_ID: 'fleet:test-agent' }
    try { return { ...await runServed(), posted: git(bare, 'rev-parse', 'refs/heads/main') !== remote } } finally { runEnv = {} }
  }
  rmSync(serverYaml, { force: true })
  const unset = await agentPost()
  assert.equal(unset.posted, false, 'no setting holds every agent post: ' + unset.stdout + unset.stderr)
  assert.notEqual(unset.status, 0)
  writeFileSync(serverYaml, `protectedSites:\n  - ${bare}\n`)
  const listed = await agentPost()
  assert.equal(listed.posted, false, 'a listed push URL is held: ' + listed.stdout + listed.stderr)
  assert.notEqual(listed.status, 0)
  writeFileSync(serverYaml, 'protectedSites: not-a-list\n')
  const broken = await agentPost()
  assert.equal(broken.posted, false, 'a setting that does not load holds every agent post')
  assert.match(broken.stderr, /key protectedSites in .*server\.yaml does not load \(.*"protectedSites" must be a list/)
  writeFileSync(serverYaml, 'protectedSites:\n  - https://example.com/course-owner/course-site.git\n')
  const unlisted = await agentPost()
  assert.equal(unlisted.status, 0, unlisted.stdout + unlisted.stderr)
  assert.equal(unlisted.posted, true, 'an unlisted push URL posts straight through')
  rmSync(serverYaml)
  const afterAgentPosts = git(site, 'rev-parse', 'HEAD')
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), afterAgentPosts)

  // 4. Counterfactual: non-publication commit or remote-ahead divergence is still refused
  writeFileSync(join(site, 'README.md'), 'manual hack')
  git(site, 'add', 'README.md')
  git(site, 'commit', '--quiet', '-m', 'WIP manual commit')
  assert.equal(isPendingPublicationAhead(site, afterAgentPosts, git(site, 'rev-parse', 'HEAD')), false)
  const refusedArbitrary = await runServed()
  assert.notEqual(refusedArbitrary.status, 0)
  assert.match(refusedArbitrary.stderr, /destination moved/)
})

test('class-publish-served refuses a homework handout zip missing submission metadata and accepts one scaffolded by classroom new', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'served-hw-header-gate-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

  // 1. Scaffold a canonical homework item via scaffoldCourseItem from a course declaring tlda-classroom-server
  const courseOrigin = join(scratch, 'course-origin')
  mkdirSync(join(courseOrigin, 'homework'), { recursive: true })
  writeFileSync(join(courseOrigin, '_quarto.yml'), [
    'project:',
    '  type: book',
    'book:',
    '  title: "Test Course"',
    '  chapters:',
    '    - index.qmd',
    '    - homework/homework-05.qmd',
  ].join('\n') + '\n')
  writeFileSync(join(courseOrigin, 'index.qmd'), '---\ntitle: "Index"\n---\n')
  writeFileSync(join(courseOrigin, 'homework/homework-05.qmd'), [
    '---',
    'title: "HW 5"',
    'tlda-classroom-server: "https://classroom.example.edu"',
    'tlda-classroom-assignment: "week5-homework"',
    'withhold-solutions: true',
    'ready: true',
    '---',
  ].join('\n') + '\n')
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'main', courseOrigin])
  git(courseOrigin, 'add', '.')
  git(courseOrigin, '-c', 'user.name=Test', '-c', 'user.email=test@example.edu', 'commit', '--quiet', '-m', 'course')

  const course = join(scratch, 'course')
  execFileSync('git', ['clone', '--quiet', courseOrigin, course])
  git(course, 'config', 'user.name', 'Test')
  git(course, 'config', 'user.email', 'test@example.edu')

  const created = scaffoldCourseItem({
    courseDir: course,
    kind: 'homework',
    name: 'homework-08',
    scheduling: 'unscheduled',
  })
  const createdQmd = readFileSync(join(created.worktree, created.path), 'utf8')
  assert.deepEqual(classroomSubmissionMetadata(createdQmd), {
    server: 'https://classroom.example.edu',
    assignmentId: 'week8-homework',
  })

  const sourceRevision = created.commit
  const bare = join(scratch, 'remote.git')
  const site = join(scratch, 'site')
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch', 'main', bare])
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'main', site])
  git(site, 'config', 'user.name', 'Test')
  git(site, 'config', 'user.email', 'test@example.edu')
  mkdirSync(join(site, 'static/book/homework'), { recursive: true })
  writeFileSync(join(site, 'static/index.html'), '<!doctype html><html><head><title>Course</title></head><body>Landing</body></html>')
  writeFileSync(join(site, 'static/book/index.html'), '<!doctype html><html><head><title>Book</title></head><body>Book</body></html>')
  git(site, 'add', '.')
  git(site, 'commit', '--quiet', '-m', 'initial site')
  git(site, 'remote', 'add', 'live', bare)
  git(site, 'push', '--quiet', '-u', 'live', 'main')
  const initialHead = git(site, 'rev-parse', 'HEAD')

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/api/projects/homework-08') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ name: 'homework-08', documentRoots: [{ path: 'homework/homework-08.qmd', format: 'qmd' }] }))
      return
    }
    if (url.pathname === '/api/projects/homework-08/published-tree') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        files: [],
        homeworkInputs: [{
          root: 'homework/homework-08.qmd',
          sourceRevision,
          buildId: 'build-hw8',
        }],
      }))
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  const configDir = join(scratch, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'machineId: test',
    'environments:',
    '  default: testing',
    '  values:',
    '    testing:',
    `      database: http://127.0.0.1:${port}`,
    `      store: http://127.0.0.1:${port}`,
    '      licenseKey: ""',
  ].join('\n'))
  writeFileSync(join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    'homework-08': {
      sourceDir: created.worktree,
      documentRoots: ['homework/homework-08.qmd'],
    },
  }))

  const deliveryDir = classroomDeliveryPath({
    cacheRoot: classroomDeliveryCache(site),
    project: 'homework-08',
    root: 'homework/homework-08.qmd',
    sourceRevision,
  })
  const writeDeliveryCache = qmdSource => {
    rmSync(deliveryDir, { recursive: true, force: true })
    mkdirSync(join(deliveryDir, 'output/homework/handouts'), { recursive: true })
    writeFileSync(
      join(deliveryDir, 'output/homework/homework-08.html'),
      '<!doctype html><html><head><title>Homework 8</title></head><body><p>Clean exercise</p></body></html>',
    )
    const zipBytes = zipSync({
      'homework-08/homework-08.qmd': new TextEncoder().encode(qmdSource),
    })
    writeFileSync(join(deliveryDir, 'output/homework/handouts/homework-08-handout.zip'), zipBytes)
    writeFileSync(join(deliveryDir, 'checked.json'), JSON.stringify({
      project: 'homework-08',
      sourceRevision,
      root: 'homework/homework-08.qmd',
      buildId: 'build-hw8',
      timings: {},
      checkedAt: new Date().toISOString(),
    }) + '\n')
  }

  const runHwPublish = async (...flags) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [SERVED_SCRIPT, site, 'live', 'refs/heads/main', bare, 'homework-08', ...flags],
        {
          env: { ...process.env, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing', TLDA_TOKEN_READ: 'test-token' },
        },
      )
      return { status: 0, stdout, stderr }
    } catch (error) {
      return { status: error.code ?? 1, stdout: error.stdout || '', stderr: error.stderr || '' }
    }
  }

  // 2. Negative control: missing submission header in packaged QMD is refused before student publication
  writeDeliveryCache('---\ntitle: "Homework 8"\n---\n\n::: {.callout-answer}\n:::\n')
  const refusedMissing = await runHwPublish()
  assert.notEqual(refusedMissing.status, 0, 'publication must refuse handout zip without submission metadata')
  assert.match(refusedMissing.stderr, /missing submission header/)
  assert.equal(git(site, 'rev-parse', 'HEAD'), initialHead, 'site HEAD must not advance on refused homework')
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), initialHead, 'remote must not advance on refused homework')

  // 3. Positive control: packaged QMD derived from scaffoldCourseItem publishes and parses cleanly via Positron parser
  const handoutFromCreated = createdQmd.replace(/^withhold-solutions:.*\n/m, '') + '\n::: {.callout-answer}\n:::\n'
  writeDeliveryCache(handoutFromCreated)
  const published = await runHwPublish()
  assert.equal(published.status, 0, published.stdout + published.stderr)
  const publishedZip = readFileSync(join(site, 'static/book/homework/handouts/homework-08-handout.zip'))
  const unzipped = unzipSync(new Uint8Array(publishedZip))
  const downloadedQmd = Buffer.from(unzipped['homework-08/homework-08.qmd']).toString('utf8')
  assert.deepEqual(classroomSubmissionMetadata(downloadedQmd), {
    server: 'https://classroom.example.edu',
    assignmentId: 'week8-homework',
  })
})
