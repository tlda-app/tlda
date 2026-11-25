import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { build } from 'esbuild'
import { chromium } from 'playwright'

test('the Download button saves the displayed Markdown bytes and reports stale publications', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tlda-markdown-click-'))
  const uploads = join(root, 'uploads')
  const projects = join(root, 'projects')
  const project = 'notes'
  process.env.TLDA_CONFIG_DIR = root
  process.env.TLDA_TOKEN_READ = 'synthetic-reader'
  await mkdir(uploads)
  await writeFile(join(root, 'server.yaml'), 'uploadDir: ' + JSON.stringify(uploads) + '\n')
  const { initProjectStore, closeProjectStore, createProject, readProject, sourceLifecycleStore } = await import('../server/lib/project-store.mjs')
  const { initAuth, requireRead } = await import('../server/lib/auth.mjs')
  const { liveMarkdownColumnForPage } = await import('../server/lib/historical-markdown.mjs')
  const { renderMarkdownColumnHtml } = await import('../server/lib/build-markdown.mjs')
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
  await initProjectStore(projects)
  t.after(async () => { await closeProjectStore(); await rm(root, { recursive: true, force: true }) })
  createProject({ name: project, format: 'markdown', mainFile: 'index.md' })
  const git = await (await sourceLifecycleStore(project)).gitRepository()
  const text = '\uFEFF# π\r\n\r\nλ  \r\n'
  const files = [
    { path: 'index.md', content: '[One](linked.markdown)\n' },
    { path: 'linked.markdown', content: text + 'linked' },
    { path: 'accepted.markdown', content: text + '{{< include linked.markdown >}}' },
  ]
  let head = null
  async function publish() {
    const revision = await git.acceptRevision({ project, parent: head, files, message: 'Synthetic document edit' })
    await git.advanceHead(project, revision, head)
    head = revision
    for (const file of files) await writeFile(join(projects, project, 'source', file.path), file.content)
  }
  await publish()
  const upload = join(uploads, '1745000000000-review.md')
  await writeFile(upload, text + 'uploaded')
  const app = express()
  app.use(express.json())
  app.use('/api/projects', (await import('../server/routes/projects.mjs')).default)
  app.use((await import('../server/routes/fleet.mjs')).createFleetRouter({ requireOperationRead: requireRead }))
  app.get('/docs/notes/*output', requireRead, async (req, res) => {
    const column = await liveMarkdownColumnForPage(project, await readProject(project), req.params.output.join('/'))
    if (!column) return res.sendStatus(404)
    const sourceBytes = await readFile(join(column.sourceRoot, column.sourceFile))
    res.set('Cache-Control', 'no-store').send(renderMarkdownColumnHtml({ ...column, sourceBytes,
      partId: column.metadata?.partId, projectName: project, isTaskDoc: false, mainFile: 'index.md' }))
  })
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { TldrawUiToastsProvider, useToasts, useValue } from 'tldraw'
      import { DocumentDownloadButton } from './src/shapes/DocumentDownloadButton'
      import { initToken } from './src/authToken'
      initToken()
      const root = createRoot(document.getElementById('host'))
      function Notices() {
        const { toasts } = useToasts()
        return useValue('messages', () => toasts.get().map(t => t.title).join(' | '), [toasts])
      }
      window.mount = props => root.render(React.createElement(TldrawUiToastsProvider, null,
        React.createElement(DocumentDownloadButton, { ...props, visibleFrame: () => document.querySelector('iframe') }),
        React.createElement('output', null, React.createElement(Notices))))
    ` }, bundle: true, format: 'esm', platform: 'browser', jsx: 'automatic', write: false,
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' }, loader: { '.css': 'empty' },
  })
  app.get('/test.js', (_req, res) => res.type('text/javascript').send(bundle.outputFiles[0].text))
  app.get('/test', (_req, res) => res.type('html').send('<iframe></iframe><div id="host"></div><script>const e={http:location.origin,ws:"ws://"+location.host};window.__TLDA_CONFIG__={name:"test",database:e,store:e,licenseKey:""}</script><script type="module" src="/test.js"></script>'))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = 'http://127.0.0.1:' + server.address().port
  const shared = '/api/file?' + new URLSearchParams({ path: upload })
  const headers = { Authorization: 'Bearer ' + process.env.TLDA_TOKEN_READ, 'Content-Type': 'application/json' }
  const part = await (await fetch(base + '/api/projects/notes/parts/transient', { method: 'POST', headers,
    body: JSON.stringify({ sourceUrl: shared }) })).json()
  assert.ok(part.partId)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(7000)
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  const downloads = []
  page.on('download', download => downloads.push(download))
  await page.goto(base + '/test?token=' + process.env.TLDA_TOKEN_READ)
  await page.waitForFunction(() => typeof window.mount === 'function')
  async function show(url, markdownColumn) {
    await page.evaluate(async ({ url, markdownColumn, token }) => {
      if (url.startsWith('/docs/')) await new Promise(resolve => {
        const frame = document.querySelector('iframe')
        frame.onload = resolve
        frame.src = url + '?token=' + token
      })
      window.mount({ url, markdownColumn })
    }, { url, markdownColumn, token: process.env.TLDA_TOKEN_READ })
  }
  const button = page.getByRole('button', { name: 'Download source file' })
  async function verify(url, column, route, filename, content) {
    await show(url, column)
    const [download] = await Promise.all([page.waitForEvent('download'), page.waitForRequest(req => new URL(req.url()).pathname === route), button.click()])
    assert.equal(download.suggestedFilename(), filename)
    assert.deepEqual(await readFile(await download.path()), Buffer.from(content))
    assert.equal((await fetch(base + (route === '/api/file' ? shared : route))).status, 401)
  }
  const column = { temporaryMarkdownColumn: true, materializedDoc: project, sourceFileName: 'review.md' }
  const filed = { ...column, materializedFile: 'accepted.html', materializedProjectPath: 'accepted.markdown' }
  const url = '/docs/notes/accepted.html'
  await verify(shared + '&render=markdown', null, '/api/file', '1745000000000-review.md', text + 'uploaded')
  await verify('/api/projects/notes/source/accepted.markdown?revision=' + head, null, '/api/projects/notes/source/accepted.markdown', 'accepted.markdown', files[2].content)
  await verify('/docs/notes/' + part.outputFile, column, '/api/projects/notes/parts/' + part.partId + '/markdown', 'review.md', text + 'uploaded')
  await verify('/docs/notes/linked.html', { ...column, materializedFile: 'linked.html' }, '/api/projects/notes/source/linked.markdown', 'linked.markdown', files[1].content)
  await verify(url, filed, '/api/projects/notes/source/accepted.markdown', 'accepted.markdown', files[2].content)
  const decline = async message => {
    await button.click()
    await page.locator('output').filter({ hasText: message }).waitFor()
    assert.equal(downloads.length, 5)
  }
  files[2].content = text + 'changed at the same path'
  await publish()
  await decline(/bytes have changed/)
  files.push({ path: 'accepted.md', content: text + 'sibling' })
  await publish()
  await decline(/no unique current source/)
  await show(url, filed)
  await decline(/no longer matches/)
})
