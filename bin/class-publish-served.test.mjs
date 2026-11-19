import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

import { resolveQmdProjectRoots } from './class-publish-served.mjs'
import { acquireDestinationCheckoutLock, isPendingPublicationAhead } from '../cli/lib/publish-class-site.mjs'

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

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/api/projects/ordinary-sampling-ii-nov17') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ name: 'ordinary-sampling-ii-nov17', mainFile: 'decks/ordinary-sampling-ii-nov17.qmd' }))
      return
    }
    if (url.pathname === '/api/projects/ordinary-sampling-ii-nov17/published-tree') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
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
  writeFileSync(join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    'ordinary-sampling-ii-nov17': {
      sourceDir: join(scratch, 'project'),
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

  const runServed = async (...flags) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [SERVED_SCRIPT, site, 'live', 'refs/heads/main', bare, 'ordinary-sampling-ii-nov17', ...flags],
        {
          env: { ...process.env, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing', TLDA_TOKEN_READ: 'test-token' },
        },
      )
      return { status: 0, stdout, stderr }
    } catch (error) {
      return { status: error.code ?? 1, stdout: error.stdout || '', stderr: error.stderr || '' }
    }
  }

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

  // 2. Simulate transient push failure: commit locally (`Post served ...`), pre-receive hook fails push
  const hook = join(bare, 'hooks/pre-receive')
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const failedPush = await runServed()
  assert.notEqual(failedPush.status, 0, 'push failure must report error')
  const localCommit = git(site, 'rev-parse', 'HEAD')
  const remoteBefore = git(bare, 'rev-parse', 'refs/heads/main')
  assert.notEqual(localCommit, remoteBefore, 'commit landed locally before push failed')
  assert.equal(isPendingPublicationAhead(site, remoteBefore, localCommit), true)

  // 3. Remove hook and retry: unpushed commit fast-forwards cleanly without wedging
  rmSync(hook)
  const recovered = await runServed()
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr)
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), localCommit, 'remote fast-forwarded to pending publication commit')

  // 4. Counterfactual: non-publication commit or remote-ahead divergence is still refused
  writeFileSync(join(site, 'README.md'), 'manual hack')
  git(site, 'add', 'README.md')
  git(site, 'commit', '--quiet', '-m', 'WIP manual commit')
  assert.equal(isPendingPublicationAhead(site, localCommit, git(site, 'rev-parse', 'HEAD')), false)
  const refusedArbitrary = await runServed()
  assert.notEqual(refusedArbitrary.status, 0)
  assert.match(refusedArbitrary.stderr, /destination moved/)
})
