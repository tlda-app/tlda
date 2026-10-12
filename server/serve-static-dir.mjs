import express from 'express'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { createCourseDocumentManifest } from './lib/course-document-manifest.mjs'

// serve-static-dir.mjs — the pic-static box is a file server, not a tlda server.
// Serves one directory of prebuilt static files (an rsynced copy of the built
// site, GitHub-Pages-style) off the persistent volume. No projects, no builds,
// no fleet store, no auth. A future "cgi-bin" endpoint for a few buttons would
// mount beside this, not inside it.

const dir = process.env.TLDA_STATIC_DIR || '/app/server/persist/static-site'
const port = Number(process.env.PORT || 5176)
// Whatever the box binds. Loopback is right when the thing publishing this port
// runs in the same container; it is wrong the moment the front door is a
// separate machine, and then the failure is a front door that connects to
// nothing rather than an error here.
const host = process.env.HOST || '0.0.0.0'

const app = express()
app.disable('x-powered-by')

// Existing chapter navigation points back to book/index.html. Its schedule
// has been retired; those links lead to the one landing instead.
app.get(['/static/book/', '/static/book/index.html'], (_req, res) => res.redirect(302, '/static/'))
app.get(['/app/book/', '/app/book/index.html'], (_req, res) => res.redirect(302, '/app/index.html'))

app.get('/document-manifest.json', (req, res, next) => {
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

  const shell = join(dir, 'app.html')
  if (!existsSync(shell)) return res.status(404).send('The preview copy has no application shell.')
  res.set('Cache-Control', 'no-cache')
  return res.sendFile(shell)
})

// Directory → index.html, extensionless → .html, everything else by filename.
// That is the GitHub Pages contract in three lines.
app.use(express.static(dir, { extensions: ['html'], index: 'index.html' }))

app.listen(port, host, () => {
  console.log(`[static] serving ${dir} on ${host}:${port}`)
})
