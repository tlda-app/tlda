import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { retainArtifact } from './build-artifacts.mjs'
import { createPreviewCopyReceiver } from '../routes/preview-copy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const CONFIG = join(REPO, 'config', 'deployments', 'preview-store')

function writeMinimalCourse(courseDir) {
  writeFileSync(join(courseDir, 'index.qmd'), '# Course\n')
  writeFileSync(join(courseDir, '_quarto.yml'), 'project:\n  type: book\nbook:\n  title: Course\n  chapters:\n    - index.qmd\n    - chapters/a.qmd\n')
  mkdirSync(join(courseDir, 'chapters'), { recursive: true })
  writeFileSync(join(courseDir, 'chapters', 'a.qmd'), '# Alpha\n')
  mkdirSync(join(courseDir, 'bin'), { recursive: true })
  writeFileSync(join(courseDir, 'bin', 'generate-index.py'), 'from pathlib import Path\nprint(Path(__file__).with_name("book-spec.json").read_text())\n')
  writeFileSync(join(courseDir, 'bin', 'book-spec.json'), JSON.stringify({
    version: 1,
    index: 'index.qmd',
    documents: ['index.qmd', 'chapters/a.qmd'],
    decks: [],
    assets: [],
    outputs: [
      { file: 'index.html', source: 'index.qmd' },
      { file: 'chapters/a.html', source: 'chapters/a.qmd' },
    ],
  }))
  writeFileSync(join(courseDir, 'bin', 'render-landing-page.py'), [
    'import sys',
    'from pathlib import Path',
    "args = [arg for arg in sys.argv[1:] if arg != '--cumulative']",
    'out = Path(args[1])',
    'out.mkdir(parents=True, exist_ok=True)',
    "(out / 'index.html').write_text('<html><head><title>Course</title></head><body><h1>Course</h1></body></html>', encoding='utf8')",
  ].join('\n') + '\n')
}

async function retainPage(storeRoot, project, root, title) {
  const from = mkdtempSync(join(tmpdir(), 'watch-backoff-art-'))
  const rel = root.replace(/\.qmd$/i, '.html')
  mkdirSync(dirname(join(from, rel)), { recursive: true })
  writeFileSync(join(from, rel), `<html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`)
  try {
    await retainArtifact({ project, root, branch: 'main', fromDir: from, sourceRevision: 'a'.repeat(40), storeRoot })
  } finally {
    rmSync(from, { recursive: true, force: true })
  }
}

test('preview-integration-watch backs off repeated unchanged assembly failures and retries on the next poll when inputs change', async t => {
  const root = mkdtempSync(join(tmpdir(), 'watch-backoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const courseDir = join(root, 'course')
  const projectsDir = join(root, 'projects')
  const storeRoot = join(root, 'store')
  const staticDir = join(root, 'served')
  const statePath = join(root, 'served.integration-state.json')
  for (const dir of [courseDir, projectsDir, storeRoot, staticDir]) mkdirSync(dir, { recursive: true })

  writeMinimalCourse(courseDir)
  for (const project of ['index', 'a']) mkdirSync(join(projectsDir, project), { recursive: true })
  symlinkSync(courseDir, join(projectsDir, 'index', 'source'))
  await retainPage(storeRoot, 'index', 'index.qmd', 'Course')
  await retainPage(storeRoot, 'a', 'chapters/a.qmd', 'Alpha')

  // Seed an established baseline with a prior appFingerprint so replaceClient=true runs patchStagedTreeForDestination:
  writeFileSync(join(staticDir, 'app.html'), '<html><head></head><body></body></html>')
  writeFileSync(join(staticDir, 'manifest.json'), JSON.stringify({
    documents: { 'qtm285-book': { name: 'qtm285-book', title: 'Course', mainFile: 'index.qmd', format: 'qmd', pages: 2, pageFiles: ['static/index.html', 'static/book/chapters/a.html'] } },
  }))
  writeFileSync(statePath, JSON.stringify({
    rootSha256: '1'.repeat(64),
    handledInputFingerprint: '2'.repeat(64),
    handledAppFingerprint: '3'.repeat(64),
  }))

  // Seed the exact unstripped-comment HTML in a carried staticDir subdirectory that triggered 27,283 loops on iMac:
  const demoDir = join(staticDir, 'reader-demos-20261028')
  mkdirSync(demoDir, { recursive: true })
  writeFileSync(join(demoDir, 'candy-oct27.html'), '<html><body><!-- /main column --><p>demo</p></body></html>')

  const secret = 'watch-backoff-secret'
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir, secret, isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const host = `http://127.0.0.1:${server.address().port}`

  const env = {
    ...process.env,
    PROJECTS_DIR: projectsDir,
    TLDA_PREVIEW_ARTIFACT_STORE: storeRoot,
    TLDA_STATIC_DIR: staticDir,
    TLDA_PREVIEW_DESTINATION: CONFIG,
    TLDA_PREVIEW_HOST: host,
    TLDA_PREVIEW_COPY_SECRET: secret,
    TLDA_PREVIEW_STATE: statePath,
  }
  delete env.TLDA_PREVIEW_SOURCE_BINDINGS
  delete env.TLDA_PREVIEW_PUBLICATION_DESTINATION

  const child = spawn(process.execPath, [join(REPO, 'bin/preview-integration-watch.mjs'), '--interval', '5'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { if (!child.killed) child.kill('SIGTERM') })

  let stdout = ''
  let stderr = ''
  child.stdout.on('data', b => { stdout += b })
  child.stderr.on('data', b => { stderr += b })

  // Let ~12.5s elapse (t=0s pass #1 fails -> retry in 5s; t=5s pass #2 fails -> backoff 10s;
  // t=10s poll wakes inside backoff window and must NOT run a 3rd staging pass):
  for (let i = 0; (stderr.match(/\[preview-integration-watch\] pass failed/g) || []).length < 2 && i < 300; i++) {
    await new Promise(r => setTimeout(r, 50))
  }
  assert.equal((stderr.match(/\[preview-integration-watch\] pass failed/g) || []).length, 2, `expected 2 initial failures:\n${stderr}`)
  await new Promise(r => setTimeout(r, 9000))
  const failuresDuringBackoff = (stderr.match(/\[preview-integration-watch\] pass failed/g) || []).length
  assert.equal(failuresDuringBackoff, 2, `unchanged failing inputs must back off across the next 5s poll instead of failing a 3rd time, got ${failuresDuringBackoff}:\n${stderr}`)

  // Fix the offending carried HTML while inside the 10s backoff window; the very next 5s poll must detect the changed input and deliver immediately:
  rmSync(demoDir, { recursive: true, force: true })
  for (let i = 0; !stdout.includes('[preview-integration-watch] pass: delivered') && i < 300; i++) {
    await new Promise(r => setTimeout(r, 50))
  }
  child.kill('SIGTERM')
  assert.match(stdout, /\[preview-integration-watch\] pass: delivered/, `expected immediate delivery on next poll after input change:\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  assert.equal(existsSync(join(staticDir, 'static', 'book', 'chapters', 'a.html')), true)
})
