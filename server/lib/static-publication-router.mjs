import express from 'express'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { createCourseDocumentManifest } from './course-document-manifest.mjs'
import { previewManifest, renderPublishedShell } from './publish-copy.mjs'
import { hasDocumentBridge, injectBridge, injectSlidesBridge } from './html-injector.mjs'

// serve-static-dir.mjs — the pic-static box is a file server, not a tlda server.
// Serves one directory of prebuilt static files (an rsynced copy of the built
// site, GitHub-Pages-style) off the persistent volume. No projects, no builds,
// no fleet store, no auth. A future "cgi-bin" endpoint for a few buttons would
// mount beside this, not inside it.

export function createStaticPublicationRouter({ dir, shellConfigForRequest = null }) {
  const app = express.Router()
  const publicPath = path => path.replace(/^\/+/, '') === '.nojekyll' || !path.split('/').some(part => part.startsWith('.'))
  // The inventory describes the finished served files. It is derived on each
  // read, so the publisher's existing second read detects a concurrent swap.
  app.get('/.tlda-preview-manifest.json', async (_req, res) => {
    try {
      res.set('Cache-Control', 'no-store')
      const inventory = await previewManifest(dir)
      const files = inventory.files.filter(file => publicPath(file.path))
      return res.json({ ...inventory, files, rootSha256: createHash('sha256').update(JSON.stringify(files)).digest('hex') })
    } catch (error) {
      return res.status(500).json({ error: `Could not inventory the served publication: ${error.message}` })
    }
  })
  // Pages' marker is a publication file too; keep other dotfiles private.
  app.get('/.nojekyll', (req, res, next) => {
    if (req.query?._tldaPublishRaw !== '1') return next()
    return res.sendFile(resolve(dir, '.nojekyll'), { dotfiles: 'allow' })
  })
  const rawFiles = express.static(dir, { index: false, redirect: false, fallthrough: false })
  app.use((req, res, next) => {
    if (req.query?._tldaPublishRaw !== '1') return next()
    let path
    try { path = decodeURIComponent(req.path) } catch { return res.status(400).send('Invalid file path.') }
    return publicPath(path) ? rawFiles(req, res, next) : res.status(404).send('Not found.')
  })

  // Existing chapter navigation points back to book/index.html. Its schedule
  // has been retired; those links lead to the one landing instead.
  app.get(['/static/book/', '/static/book/index.html'], (req, res) => res.redirect(302, `${req.baseUrl}/static/`))
  app.get(['/app/book/', '/app/book/index.html'], (req, res) => res.redirect(302, `${req.baseUrl}/app/index.html`))

  app.get('/document-manifest.json', (req, res, next) => {
    if (existsSync(join(dir, 'document-manifest.json'))) return next()
    const pageInfoPath = join(dir, 'static', 'page-info.json')
    // Flat project copies still serve their own build-written manifest.
    if (!existsSync(pageInfoPath)) return next()
    try {
      const pages = JSON.parse(readFileSync(pageInfoPath, 'utf8'))
      const manifest = createCourseDocumentManifest(pages, 'static/')
      for (const page of manifest.pages) {
        if (!statSync(join(dir, page.file)).isFile()) {
          throw new Error(`Publication page is not a file: ${page.file}`)
        }
      }
      res.set('Cache-Control', 'no-cache')
      return res.json(manifest)
    } catch (error) {
      return res.status(error.code === 'ENOENT' ? 404 : 500).json({
        error: `Could not generate the course document manifest from ${pageInfoPath}: ${error.message}`,
      })
    }
  })

  // `app/` opens the reader shell for the corresponding static page. The canvas
  // loads that static page too; the app has no independently rendered book.
  // Only claim a route whose rendered page exists: otherwise an invented chapter
  // would receive the shell with 200 and hide the broken link. `_tldaShape` is the
  // canvas iframe asking for the page bytes themselves, so it falls through.
  const sendShell = (req, res) => {
    const shell = join(dir, 'app.html')
    if (!existsSync(shell)) return res.status(404).send('The preview copy has no application shell.')
    res.set('Cache-Control', 'no-cache')
    const source = readFileSync(shell, 'utf8')
    return shellConfigForRequest && !source.includes('<script data-tlda-publication>')
      ? res.type('html').send(renderPublishedShell(source, shellConfigForRequest(req)))
      : res.sendFile(resolve(shell))
  }
  app.get('/app.html', sendShell)
  app.use('/app', (req, res, next) => {
    if (req.query?._tldaShape != null) return next()

    const extension = extname(req.path)
    if (extension && extension !== '.html' && extension !== '.htm') return next()

    let requested
    try {
      requested = resolve(dir, 'static', `.${decodeURIComponent(req.path)}`)
    } catch {
      return next()
    }
    const inside = relative(join(dir, 'static'), requested)
    if (inside.startsWith('..') || resolve(join(dir, 'static'), inside) !== requested) return next()

    const candidates = extension
      ? [requested]
      : [requested, `${requested}.html`, join(requested, 'index.html')]
    const isFile = candidate => {
      try {
        return statSync(candidate).isFile()
      } catch {
        return false
      }
    }
    if (!candidates.some(isFile)) {
      try {
        if (statSync(requested).isDirectory()) return res.status(404).send('Not found.')
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      }
      return next()
    }

    // A mounted publication has a destination base that legacy /app paths do
    // not encode. Use the same file-hosting shell URL emitted in the archive.
    // Its `location` names the page from the site root (`static/book/...`), as
    // the site's own reader stubs and its document manifest do: the reader's
    // canvas loads <base><location>.
    if (req.baseUrl !== '/app') {
      const base = req.baseUrl.slice(0, -'/app'.length)
      const params = new URLSearchParams(req.url.split('?')[1] || '')
      const file = relative(dir, candidates.find(isFile)).split('\\').join('/')
      params.set('location', file)
      return res.redirect(302, `${base}/app.html?${params}`)
    }
    return sendShell(req, res)
  })

  // Previously published HTML may predate the build-time bridge. Attach the
  // same instrumentation only to canvas responses, leaving native bytes alone.
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.query?._tldaShape == null) return next()
    let path
    try { path = decodeURIComponent(req.path) } catch { return next() }
    if (!/\.html?$/i.test(path) || path.split('/').some(part => part.startsWith('.'))) return next()
    const file = resolve(dir, `.${path}`)
    const inside = relative(resolve(dir), file)
    if (inside.startsWith('..')) return next()
    try {
      if (!statSync(file).isFile()) return next()
      const html = readFileSync(file, 'utf8')
      if (hasDocumentBridge(html)) return next()
      const isDeck = /<div\b[^>]*\bclass=["'][^"']*\breveal\b[^"']*["']/i.test(html)
      res.set('Cache-Control', 'no-cache')
      return res.type('html').send(isDeck
        ? injectSlidesBridge(html, { publication: true })
        : injectBridge(html, '', '', { publication: true }))
    } catch (error) {
      return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? next() : next(error)
    }
  })

  // Directory → index.html, extensionless → .html, everything else by filename.
  // That is the GitHub Pages contract in three lines.
  app.use(express.static(dir, { extensions: ['html'], index: 'index.html' }))
  // A missing mounted asset must not reach the outer viewer SPA fallback.
  app.use((_req, res) => res.status(404).type('text').send('Not found.'))

  return app
}
