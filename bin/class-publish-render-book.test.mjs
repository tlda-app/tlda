// A failed book render reports what the render said. The publisher's log is
// the only record a class seat has, and it used to carry only
// "quarto render … exited 1" while the cause scrolled past above it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), 'class-publish-render-book.mjs')

function book(t) {
  const dir = mkdtempSync(join(tmpdir(), 'render-book-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n')
  writeFileSync(join(dir, 'index.qmd'), '# Index\n')
  const plan = join(dir, 'plan.json')
  writeFileSync(plan, JSON.stringify({ sourcePaths: {} }))
  return { dir, plan }
}

const run = (dir, plan, script) => spawnSync(process.execPath,
  [WRAPPER, dir, plan, 'index.qmd', '--', process.execPath, '-e', script], { encoding: 'utf8' })

test('a failed render carries its stderr and stdout tails, what ran, and where', t => {
  const { dir, plan } = book(t)
  const result = run(dir, plan, "console.log('UNDEFINED: \\\\model in chapters/x.qmd'); console.error('ERROR: pre-render script failed'); process.exit(3)")
  assert.equal(result.status, 1)
  const message = result.stderr.slice(result.stderr.indexOf('class-publish-render-book:'))
  assert.match(message, /exited 3 in /)
  assert.ok(message.includes(dir))
  assert.match(message, /started \d{4}-\d\d-\d\dT[\d:.]+Z, ended \d{4}-\d\d-\d\dT[\d:.]+Z/)
  assert.match(message, /--- last stderr ---\nERROR: pre-render script failed/)
  assert.match(message, /--- last stdout ---\nUNDEFINED: \\model in chapters\/x\.qmd/)
  // The output still streams live, as before.
  assert.match(result.stdout, /UNDEFINED: \\model/)
})

test('a successful render passes its output through and exits 0', t => {
  const { dir, plan } = book(t)
  const result = run(dir, plan, "console.log('Output created: _book/index.html')")
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Output created/)
  assert.doesNotMatch(result.stderr, /class-publish-render-book:/)
})

// Stopping a publish mid-render (Ctrl-C, or a SIGTERM to the publisher) used
// to kill the wrapper before its cleanup, leaving every stand-in in the
// course checkout, where the next render refuses to replace it.
test('a stop signal ends the whole render, removes the stand-ins and exits 128+signal', async t => {
  const { dir, plan } = book(t)
  writeFileSync(join(dir, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n    - chapters/bound.qmd\n')
  const live = join(dir, 'live-bound.qmd')
  writeFileSync(live, '---\ntitle: "Bound Chapter"\nready: true\n---\n\n# First Heading\n\nBody.\n')
  writeFileSync(plan, JSON.stringify({ sourcePaths: { 'chapters/bound.qmd': live } }))
  const standIn = join(dir, 'chapters/bound.qmd')
  // The render, like Quarto over R, runs a grandchild; both must end.
  const script = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });"
    + " console.log('render ' + process.pid + ' grandchild ' + c.pid); setInterval(() => {}, 1000)"
  const child = spawn(process.execPath, [WRAPPER, dir, plan, 'index.qmd', '--', process.execPath, '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const pids = await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      stdout += chunk
      const match = /render (\d+) grandchild (\d+)/.exec(stdout)
      if (match) resolve([Number(match[1]), Number(match[2])])
    })
    child.on('exit', () => reject(new Error(`wrapper exited before the render started: ${stderr}`)))
  })
  assert.ok(existsSync(standIn), 'the stand-in is in place during the render')
  child.kill('SIGTERM')
  const status = await new Promise(resolve => child.on('exit', code => resolve(code)))
  assert.equal(status, 143)
  assert.ok(!existsSync(standIn), 'the stand-in is removed')
  assert.match(stderr, /stopped by SIGTERM; 1 book stand-in\(s\) removed/)
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let i = 0; i < 40 && pids.some(alive); i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(pids.filter(alive), [], 'the render and its grandchild have ended')
})

// A stopped render also leaves knitr's `<item>.rmarkdown` beside the item.
// It is removed when the stopped run made it, and only then.
async function renderStoppedWhileWriting(dir, plan) {
  // Like knitr: write the intermediate, then keep rendering until stopped.
  const script = "require('node:fs').writeFileSync('index.rmarkdown', 'knitr intermediate'); console.log('rendering'); setInterval(() => {}, 1000)"
  const child = spawn(process.execPath, [WRAPPER, dir, plan, 'index.qmd', '--', process.execPath, '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('rendering')) resolve() })
    child.on('exit', () => reject(new Error(`wrapper exited before the render started: ${stderr}`)))
  })
  child.kill('SIGTERM')
  const status = await new Promise(resolve => child.on('exit', code => resolve(code)))
  return { status, stderr }
}

test('a stopped render removes the knitr intermediate its own run created', async t => {
  const { dir, plan } = book(t)
  const { status, stderr } = await renderStoppedWhileWriting(dir, plan)
  assert.equal(status, 143)
  assert.ok(!existsSync(join(dir, 'index.rmarkdown')), 'the intermediate the run made is removed')
  assert.match(stderr, /removed the stopped run's .*index\.rmarkdown/)
})

test('a knitr intermediate that was already there, or that git tracks, is left alone', async t => {
  const existing = book(t)
  writeFileSync(join(existing.dir, 'index.rmarkdown'), 'there before the run')
  assert.equal((await renderStoppedWhileWriting(existing.dir, existing.plan)).status, 143)
  assert.ok(existsSync(join(existing.dir, 'index.rmarkdown')), 'a file present before the run is kept')

  const trackedBook = book(t)
  const git = (...args) => spawnSync('git', ['-C', trackedBook.dir, ...args], { encoding: 'utf8', env: {
    ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } })
  git('init', '-q')
  writeFileSync(join(trackedBook.dir, 'index.rmarkdown'), 'committed')
  git('add', 'index.rmarkdown')
  git('commit', '-q', '-m', 'track it')
  rmSync(join(trackedBook.dir, 'index.rmarkdown'))
  assert.equal((await renderStoppedWhileWriting(trackedBook.dir, trackedBook.plan)).status, 143)
  assert.equal(readFileSync(join(trackedBook.dir, 'index.rmarkdown'), 'utf8'), 'knitr intermediate', 'a tracked path is kept')
})
