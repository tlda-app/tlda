// class-publish's LIVE check against a fake GitHub API and a fake Pages site.
//
// 2026-12-01: `class-publish live` pushed the Dec 1 deck and schedule, the
// Pages deploy-pages step failed, and the agent reported it posted. A push is
// not a post: LIVE only after the deploy succeeded and the pages serve the
// pushed bytes; otherwise NOT LIVE, non-zero.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./class-publish-live.mjs', import.meta.url))

function siteCheckout() {
  const dir = mkdtempSync(join(tmpdir(), 'class-publish-live-'))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'test')
  mkdirSync(join(dir, 'static/book/decks'), { recursive: true })
  writeFileSync(join(dir, 'static/book/index.html'), '<p>Nov 26: TBD</p>\n')
  writeFileSync(join(dir, 'static/book/decks/old.html'), '<p>old deck</p>\n')
  git('add', '-A'); git('commit', '-qm', 'before')
  const before = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'static/book/index.html'), '<p>Dec 1: Why Was It So Hard to Prove Smoking Causes Cancer?</p>\n')
  writeFileSync(join(dir, 'static/book/decks/validity-dec01.html'), '<p>the Dec 1 deck</p>\n')
  writeFileSync(join(dir, 'static/book/decks/validity-dec01.css'), 'p {}\n')
  git('add', '-A'); git('commit', '-qm', 'Post the Dec 1 deck and schedule')
  return { dir, before, after: git('rev-parse', 'HEAD'), show: path => execFileSync('git', ['-C', dir, 'show', `HEAD:${path}`]) }
}

// runs(sha, polls) -> the workflow_runs the API reports on that poll;
// page(path) -> the body the site serves, or null for 404.
async function fakeGitHub(t, { runs, page }) {
  let polls = 0
  const seen = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fake')
    if (url.pathname === '/repos/example/example.github.io/actions/runs') {
      polls++
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ workflow_runs: runs(url.searchParams.get('head_sha'), polls) }))
    }
    if (url.pathname.startsWith('/site/')) {
      seen.push(url.pathname.slice('/site/'.length) + url.search)
      const body = page(url.pathname.slice('/site/'.length))
      if (body == null) { res.statusCode = 404; return res.end('not found') }
      return res.end(body)
    }
    res.statusCode = 404; res.end()
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  return { api: origin, siteBase: `${origin}/site/`, polls: () => polls, seen }
}

function run(site, fake, { timeoutMs = 3000 } = {}) {
  return new Promise(done => {
    const child = spawn(process.execPath, [cli, site.dir, 'git@github.com:example/example.github.io.git', site.before, site.after], {
      env: { ...process.env, GITHUB_TOKEN: '', CLASS_PUBLISH_GITHUB_API: fake.api, CLASS_PUBLISH_SITE_BASE: fake.siteBase,
        CLASS_PUBLISH_DEPLOY_TIMEOUT_MS: String(timeoutMs), CLASS_PUBLISH_POLL_MS: '50' },
    })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { out += chunk })
    child.on('close', code => done({ code, out }))
  })
}

const pagesRun = (sha, status, conclusion = null) => ({ name: 'Deploy to GitHub Pages', head_sha: sha, status, conclusion,
  created_at: '2026-12-01T23:00:00Z', html_url: `https://github.com/example/example.github.io/actions/runs/42` })

test('LIVE after the deploy succeeds and the changed pages serve the pushed bytes', async t => {
  const site = siteCheckout()
  const fake = await fakeGitHub(t, {
    runs: (sha, polls) => [{ name: 'CI', status: 'completed', conclusion: 'failure', created_at: '2026-12-01T23:01:00Z' },
      pagesRun(sha, polls < 3 ? 'in_progress' : 'completed', 'success')],
    page: path => site.show(path),
  })
  const { code, out } = await run(site, fake)
  assert.equal(code, 0, out)
  assert.match(out, /^LIVE: .* 2 page\(s\) serve the pushed content.*run https:\/\/github\.com\/example\/example\.github\.io\/actions\/runs\/42$/m)
  assert.ok(fake.polls() >= 3, 'it waited for the run to complete')
  assert.match(out, /^CHANGED ROW: Dec 1: Why Was It So Hard to Prove Smoking Causes Cancer\?$/m, 'the new schedule row is named')
  assert.deepEqual(fake.seen.map(path => path.replace(/\?.*/, '')), ['static/book/index.html', 'static/book/decks/validity-dec01.html'],
    'the changed pages, the index first; unchanged pages and non-HTML files are not fetched')
  assert.ok(fake.seen.every(path => path.includes(`class-publish=${site.after.slice(0, 12)}`)), 'cache-busted')
})

test('NOT LIVE, non-zero, when the Pages deploy fails', async t => {
  const site = siteCheckout()
  const fake = await fakeGitHub(t, { runs: sha => [pagesRun(sha, 'completed', 'failure')], page: path => site.show(path) })
  const { code, out } = await run(site, fake)
  assert.equal(code, 1)
  assert.match(out, /^NOT LIVE: the Pages deploy for [0-9a-f]{7} ended "failure", run https:\/\/github\.com\/.*\/runs\/42$/m)
  assert.doesNotMatch(out, /^LIVE/m)
})

test('NOT LIVE, non-zero, when no deploy finishes in time', async t => {
  const site = siteCheckout()
  const stuck = await fakeGitHub(t, { runs: sha => [pagesRun(sha, 'queued')], page: path => site.show(path) })
  let result = await run(site, stuck, { timeoutMs: 400 })
  assert.equal(result.code, 1)
  assert.match(result.out, /^NOT LIVE: the Pages deploy for [0-9a-f]{7} was still "queued" after 0 s, run .*runs\/42$/m)
  const absent = await fakeGitHub(t, { runs: () => [], page: path => site.show(path) })
  result = await run(site, absent, { timeoutMs: 400 })
  assert.equal(result.code, 1)
  assert.match(result.out, /^NOT LIVE: no Pages deploy run for [0-9a-f]{7} appeared within 0 s, run https:\/\/github\.com\/example\/example\.github\.io\/actions$/m)
})

test('NOT LIVE when the deploy succeeded but the site still serves the old page', async t => {
  const site = siteCheckout()
  const fake = await fakeGitHub(t, {
    runs: sha => [pagesRun(sha, 'completed', 'success')],
    page: path => path === 'static/book/index.html' ? '<p>Nov 26: TBD</p>\n' : site.show(path),
  })
  const { code, out } = await run(site, fake)
  assert.equal(code, 1)
  assert.match(out, /^NOT LIVE: the deploy succeeded but 1 page\(s\) do not serve the pushed content: .*static\/book\/index\.html.* differ .*, run .*runs\/42$/m)
})

test('a destination outside GitHub is reported as pushed and unchecked, never LIVE', async () => {
  const site = siteCheckout()
  const out = execFileSync(process.execPath, [cli, site.dir, '/tmp/site.git', site.before, site.after], { encoding: 'utf8' })
  assert.match(out, /^PUSHED, NOT CHECKED: [0-9a-f]{7} went to \/tmp\/site\.git, which is not a GitHub repository/m)
  assert.doesNotMatch(out, /^LIVE/m)
})
