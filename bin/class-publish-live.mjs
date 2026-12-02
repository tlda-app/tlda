// After class-publish pushes, wait for GitHub Pages to deploy that commit and
// read the changed pages back from the public site. Only then is it live.
//
//   node bin/class-publish-live.mjs <site-checkout> <push-url> <before-sha> <after-sha>
//
// Prints `LIVE: …` and exits 0 when the Pages run for <after-sha> succeeded
// and every checked page serves the pushed bytes. Otherwise prints
// `NOT LIVE: <reason>, run <url>` and exits 1. A push is not a post: on
// 2026-12-01 a push landed, the deploy-pages step failed, and students kept
// the old schedule while the agent reported it posted.
//
// CLASS_PUBLISH_GITHUB_API, CLASS_PUBLISH_SITE_BASE, CLASS_PUBLISH_DEPLOY_TIMEOUT_MS
// and CLASS_PUBLISH_POLL_MS override the defaults (for tests). GITHUB_TOKEN,
// when set, raises the API rate limit; the public read needs none.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const MAX_PAGES = 40

/** owner/name of a GitHub push URL (https or ssh), or null. */
export function githubRepository(url) {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(String(url).trim())
  return match ? { owner: match[1], name: match[2] } : null
}

/** Where Pages serves a repository: a user site at its root, a project site under its name. */
export function pagesBase({ owner, name }) {
  return name.toLowerCase() === `${owner.toLowerCase()}.github.io`
    ? `https://${owner.toLowerCase()}.github.io/`
    : `https://${owner.toLowerCase()}.github.io/${name}/`
}

const isPagesRun = run => /pages/i.test(`${run.name || ''} ${run.path || ''}`)

/**
 * Wait for the Pages workflow run for `sha` to finish. Resolves
 * { ok, reason, runUrl }.
 */
export async function waitForPagesRun({ api, repo, sha, timeoutMs, pollMs, fetchImpl = fetch, now = () => Date.now(), sleep }) {
  const wait = sleep || (ms => new Promise(done => setTimeout(done, ms)))
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'class-publish' }
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  const url = `${api.replace(/\/$/, '')}/repos/${repo.owner}/${repo.name}/actions/runs?head_sha=${sha}&per_page=20`
  const deadline = now() + timeoutMs
  let run = null
  let lastError = null
  for (;;) {
    try {
      const response = await fetchImpl(url, { headers })
      if (!response.ok) lastError = `GitHub API ${url} answered HTTP ${response.status}`
      else {
        lastError = null
        const runs = ((await response.json()).workflow_runs || []).filter(isPagesRun)
        run = runs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null
        if (run?.status === 'completed') {
          return run.conclusion === 'success'
            ? { ok: true, runUrl: run.html_url }
            : { ok: false, reason: `the Pages deploy for ${sha.slice(0, 7)} ended "${run.conclusion}"`, runUrl: run.html_url }
        }
      }
    } catch (error) {
      lastError = `GitHub API ${url} unreachable: ${error.message}`
    }
    if (now() >= deadline) {
      const seconds = Math.round(timeoutMs / 1000)
      const reason = run
        ? `the Pages deploy for ${sha.slice(0, 7)} was still "${run.status}" after ${seconds} s`
        : `no Pages deploy run for ${sha.slice(0, 7)} appeared within ${seconds} s${lastError ? ` (last error: ${lastError})` : ''}`
      return { ok: false, reason, runUrl: run?.html_url || `https://github.com/${repo.owner}/${repo.name}/actions` }
    }
    await wait(pollMs)
  }
}

/** The pages a push changed that students open: its HTML files, the book index first. */
export function pagesToCheck(changed) {
  const html = changed.filter(path => /\.html?$/i.test(path))
  const index = html.filter(path => path === 'static/book/index.html')
  return [...index, ...html.filter(path => path !== 'static/book/index.html')].slice(0, MAX_PAGES)
}

/** Fetch each page (cache-busted) and compare it with the pushed bytes. */
export async function checkServedPages({ base, sha, pages, expected, fetchImpl = fetch }) {
  const problems = []
  for (const path of pages) {
    const url = new URL(path, base)
    url.searchParams.set('class-publish', sha.slice(0, 12))
    let response
    try { response = await fetchImpl(url, { headers: { 'cache-control': 'no-cache' } }) }
    catch (error) { problems.push(`${url} unreachable: ${error.message}`); continue }
    if (!response.ok) { problems.push(`${url} answered HTTP ${response.status}`); continue }
    const body = Buffer.from(await response.arrayBuffer())
    if (!body.equals(expected(path))) problems.push(`${url} serves ${body.length} bytes that differ from the pushed ${path} (${expected(path).length} bytes)`)
  }
  return problems
}

/** The text of the book index's added lines (its new schedule rows), at most three. */
export function changedIndexRows(diff) {
  return diff.split('\n')
    .filter(line => line.startsWith('+') && !line.startsWith('+++'))
    .map(line => line.slice(1).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim())
    .filter(text => /[A-Za-z]{3}/.test(text))
    .slice(0, 3)
    .map(text => text.length > 160 ? `${text.slice(0, 157)}...` : text)
}

export async function verifyLive({ checkout, pushUrl, before, after, api, siteBase, timeoutMs, pollMs, fetchImpl = fetch, log = console.log }) {
  const repo = githubRepository(pushUrl)
  // A destination outside GitHub (a local bare repository in a test, say) has
  // no Pages deploy to wait for. That is said as what it is, never as LIVE.
  if (!repo) return { ok: true, line: `PUSHED, NOT CHECKED: ${after.slice(0, 7)} went to ${pushUrl}, which is not a GitHub repository, so no Pages deploy was checked` }
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { maxBuffer: 1 << 28 })
  const changed = String(git('diff', '--name-only', '-z', before, after)).split('\0').filter(Boolean)
  log(`waiting for the Pages deploy of ${after.slice(0, 7)} (${changed.length} changed file(s); up to ${Math.round(timeoutMs / 1000)} s)`)
  const run = await waitForPagesRun({ api, repo, sha: after, timeoutMs, pollMs, fetchImpl })
  if (!run.ok) return { ok: false, line: `NOT LIVE: ${run.reason}, run ${run.runUrl}` }
  const base = siteBase || pagesBase(repo)
  const pages = pagesToCheck(changed)
  const problems = await checkServedPages({ base, sha: after, pages, expected: path => git('show', `${after}:${path}`), fetchImpl })
  if (problems.length) return { ok: false, line: `NOT LIVE: the deploy succeeded but ${problems.length} page(s) do not serve the pushed content: ${problems.join('; ')}, run ${run.runUrl}` }
  const rows = changed.includes('static/book/index.html')
    ? changedIndexRows(String(git('diff', '-U0', before, after, '--', 'static/book/index.html')))
    : []
  for (const row of rows) log(`CHANGED ROW: ${row}`)
  return { ok: true, line: `LIVE: ${after.slice(0, 7)} deployed and ${pages.length} page(s) serve the pushed content${pages.length ? `: ${pages.map(path => new URL(path, base).href).join(' ')}` : ''}, run ${run.runUrl}` }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [checkout, pushUrl, before, after] = process.argv.slice(2)
  if (!checkout || !pushUrl || !before || !after) {
    console.error('usage: class-publish-live.mjs <site-checkout> <push-url> <before-sha> <after-sha>')
    process.exit(2)
  }
  const result = await verifyLive({
    checkout, pushUrl, before, after,
    api: process.env.CLASS_PUBLISH_GITHUB_API || 'https://api.github.com',
    siteBase: process.env.CLASS_PUBLISH_SITE_BASE || null,
    timeoutMs: Number(process.env.CLASS_PUBLISH_DEPLOY_TIMEOUT_MS) || 10 * 60 * 1000,
    pollMs: Number(process.env.CLASS_PUBLISH_POLL_MS) || 20 * 1000,
  })
  console.log(result.line)
  process.exitCode = result.ok ? 0 : 1
}
