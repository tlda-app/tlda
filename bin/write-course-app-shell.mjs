#!/usr/bin/env node
// Make a published course `app/` half openable by the app on a plain file host.
//
// The half already holds the rendered pages and `page-info.json`. A file host
// has no server to answer for the rest, so this writes what the app reads in
// `pages: files` mode, all at the half's root (the app is built with
// VITE_BASE_PATH=/app/, so its base is this directory):
//   app.html               the app shell carrying the destination's config
//   index.html             sends the directory address to the first page through it
//   assets/…               the built app
//   manifest.json          the one document this copy carries
//   document-manifest.json its ordered pages, from page-info.json
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { patchStagedTreeForDestination } from '../server/lib/publish-copy.mjs'
import { createCourseDocumentManifest } from '../server/lib/course-document-manifest.mjs'
import { writeDocumentManifest } from '../server/lib/document-manifest.mjs'

const usage = 'usage: node bin/write-course-app-shell.mjs <app-half-directory> <dist-directory> <destination-config-directory> <document-name>'
const [appDir, distDir, configDir, name, ...extra] = process.argv.slice(2)
if (!appDir || !distDir || !configDir || !name || extra.length) throw new Error(usage)

const root = resolve(appDir)
const pageInfoPath = join(root, 'page-info.json')
if (!existsSync(pageInfoPath)) throw new Error(`${root} has no page-info.json; it is not a course app half`)
const pages = JSON.parse(readFileSync(pageInfoPath, 'utf8'))

const patched = await patchStagedTreeForDestination({
  staging: root, distDir: resolve(distDir), configDir: resolve(configDir),
  document: {
    name,
    record: {
      name, format: 'qmd', sourceFormat: 'qmd', renderer: 'quarto',
      documentFormat: 'html', renderedFormat: 'html',
      pages: pages.length, buildStatus: 'success',
    },
  },
})
// A directory address on a file host serves index.html, and the app opens a page
// through `app.html?location=<page>` (presentationPath, prefix 'files'). So the
// directory address goes to the first page that way, rather than to a bare shell
// that has no page to center on.
const first = encodeURIComponent(pages[0].file)
writeFileSync(join(root, 'index.html'),
  `<!doctype html>\n<meta charset="utf-8">\n<meta http-equiv="refresh" content="0; url=${patched.shell}?location=${first}">\n<link rel="canonical" href="${patched.shell}?location=${first}">\n`)
writeDocumentManifest(root, createCourseDocumentManifest(pages, ''))
console.log(`Wrote the app shell, manifest.json and document-manifest.json into ${root} for ${pages.length} pages, pointed at ${patched.config.store.http}`)
