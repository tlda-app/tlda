import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, resolve } from 'node:path'

import { assembleCourseAppSite } from './course-app-build.mjs'
import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'

export function publicationRedirect(destination) {
  const href = destination.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
  const jsDestination = JSON.stringify(destination).replace(/</g, '\\u003c')
  return `<!doctype html>\n<meta charset="utf-8">\n<script>location.replace(${jsDestination}+window.location.hash)</script>\n<meta http-equiv="refresh" content="0; url=${href}">\n<link rel="canonical" href="${href}">\n`
}

export function appPageRedirectStub(appFile, staticFile, courseId = null) {
  const shell = posix.relative(posix.dirname(appFile), 'app.html')
  const courseParam = typeof courseId === 'string' && courseId.trim()
    ? `&course=${encodeURIComponent(courseId.trim())}`
    : ''
  return publicationRedirect(`${shell}?location=${encodeURIComponent(staticFile)}${courseParam}`)
}

/**
 * Map every published static page `static/<rel>` (plus `static/index.html` and
 * `static/book/index.html` when present) to its `app/<rel>` redirect stub.
 */
export function publishedAppRedirects(staticFiles, { courseId = null, hasStaticIndex = false, hasBookIndex = false } = {}) {
  const redirects = new Map()
  const ordered = [...staticFiles]
  if (hasStaticIndex && !ordered.includes('static/index.html')) ordered.push('static/index.html')
  if (hasBookIndex && !ordered.includes('static/book/index.html')) ordered.push('static/book/index.html')
  for (const staticFile of ordered) {
    if (typeof staticFile !== 'string' || !staticFile.startsWith('static/')) continue
    const rel = staticFile.slice('static/'.length)
    if (!rel || rel.startsWith('/') || rel.split('/').some(part => !part || part === '.' || part === '..')) continue
    const appFile = `app/${rel}`
    redirects.set(appFile, appPageRedirectStub(appFile, staticFile, courseId))
  }
  return redirects
}

export const ROOT_REDIRECT = publicationRedirect('./static/')

function pathsOverlap(a, b) {
  const left = `${resolve(a)}/`
  const right = `${resolve(b)}/`
  return left.startsWith(right) || right.startsWith(left)
}

export function moveAppBook(appDir, app) {
  const oldBook = join(appDir, '_book')
  const newBook = join(appDir, 'book')
  if (!existsSync(oldBook)) throw new Error('app compiler produced no _book directory')
  renameSync(oldBook, newBook)
  for (const asset of app.spec.assets) {
    const source = join(appDir, asset)
    const destination = join(newBook, asset)
    if (!existsSync(source)) continue
    mkdirSync(dirname(destination), { recursive: true })
    renameSync(source, destination)
  }
  app.pages = app.pages.map(page => ({ ...page, file: page.file.replace(/^_book\//, 'book/') }))
  writeFileSync(join(appDir, 'page-info.json'), `${JSON.stringify(app.pages, null, 2)}\n`)
}

function pruneStatic(staticDir, renderedDir, app) {
  const allPages = JSON.parse(readFileSync(join(renderedDir, 'page-info.json'), 'utf8'))
  const selected = new Set(app.pages.map(page => page.file))
  for (const page of allPages) {
    const file = page.file.replace(/^_book\//, 'book/')
    if (selected.has(file)) continue
    rmSync(join(staticDir, file), { force: true })
    rmSync(join(staticDir, file.replace(/\.html$/i, '_files')), { recursive: true, force: true })
    if (page?.source?.file) rmSync(join(staticDir, 'book', page.source.file), { force: true })
  }
}

function unwrapLinksToMissingFiles(root, files) {
  const anchor = /<a\b[^>]*\bhref=(['"])([^'"]+)\1[^>]*>([\s\S]*?)<\/a>/gi
  const link = /<link\b[^>]*\bhref=(['"])([^'"]+)\1[^>]*>/gi
  for (const file of files) {
    const path = join(root, file)
    if (!existsSync(path)) continue
    const html = readFileSync(path, 'utf8')
    const pointsToMissingFile = rawHref => {
      const href = rawHref.split(/[?#]/, 1)[0]
      if (!href || href.startsWith('/') || href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return false
      let decoded
      try {
        decoded = decodeURIComponent(href)
      } catch {
        return false
      }
      const target = resolve(dirname(path), decoded)
      return pathsOverlap(root, target) && !existsSync(target)
    }
    const cleaned = html
      .replace(anchor, (whole, _quote, rawHref, contents) => pointsToMissingFile(rawHref) ? contents : whole)
      .replace(link, (whole, _quote, rawHref) => pointsToMissingFile(rawHref) ? '' : whole)
    if (cleaned !== html) writeFileSync(path, cleaned)
  }
}

function* walkRegularFiles(root) {
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      // A symlink is never descended or replaced: the generator writes real
      // files, and a link here would be a previous pass's output, which the
      // root removal above already deleted. Following one would risk a cycle.
      if (entry.isSymbolicLink()) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(path)
      else if (entry.isFile()) yield path
    }
  }
}

/**
 * Replace every static file byte-identical to its app twin with a relative
 * symlink to that twin.
 *
 * The static tree is the course generator's rendering of the same book the
 * app tree assembles, and in practice the two agree byte for byte on every
 * shared path (measured 2026-09-29: 1,129 of 1,129 shared files identical;
 * only the static index, four static assets, and two app manifests are
 * unshared). Carrying both copies costs the duplication at every stage that
 * moves the output — seed, assembly, cache, transfer, swap — so the static
 * copy becomes links and the app tree stays the one real copy.
 *
 * Content-gated, not assumed: a file links only when the app twin exists as
 * a regular file with identical bytes, and anything else — a diverged page,
 * a static-only asset, an unreadable file — stays a real file. A future
 * generator change that diverges a page therefore degrades to today's
 * behaviour for that page rather than breaking it. The links are relative so
 * the publication stays relocatable, and they are recreated on every build
 * after the root removal, so no stale link can survive a rebuild.
 */
export function linkIdenticalStaticToApp(staticDir, appDir) {
  let linked = 0
  let kept = 0
  let linkedBytes = 0
  for (const staticPath of walkRegularFiles(staticDir)) {
    const rel = relative(staticDir, staticPath)
    const appPath = join(appDir, rel)
    let useLink = false
    try {
      if (lstatSync(staticPath).isFile() && lstatSync(appPath).isFile()) {
        const a = readFileSync(staticPath)
        // Size first so the common divergent case never pays for a compare.
        if (a.length === statSync(appPath).size && a.equals(readFileSync(appPath))) useLink = true
      }
    } catch {
      useLink = false
    }
    if (!useLink) {
      kept += 1
      continue
    }
    const target = relative(dirname(staticPath), appPath)
    const staging = `${staticPath}.tlda-link`
    symlinkSync(target, staging)
    renameSync(staging, staticPath)
    linked += 1
    linkedBytes += statSync(appPath).size
  }
  return { linked, kept, linkedBytes }
}

/**
 * Install a completed staged publication into a live output slot.
 *
 * Only the publication's own paths move: the `static/` and `app/` halves and
 * the root redirect. Every other existing byte in the output stays — flat
 * served pages, assets, manifests — because the slot already serves them and
 * the published-tree consumer inventories the halves independently.
 *
 * The whole stage is read and validated before anything is mutated. Each
 * existing half moves aside into the stage first and its replacement moves in
 * after, so no existing half is ever deleted to make room for a replacement
 * that then fails to install; the asides drop only once the install is fully
 * in place. Any install failure rolls this operation's halves back — freshly
 * installed halves come out, asides move home, a root redirect this operation
 * wrote comes out — and the original error propagates. The root redirect is
 * written only when the root has none; a differing one is preserved and its
 * disposition is returned (not just logged), since it is a served byte this
 * publication does not own and the CLI result must not claim it was installed.
 */
export function installPublicationHalves(stageRoot, outputRoot, log = console.log) {
  const stage = resolve(stageRoot)
  const root = resolve(outputRoot)
  if (!existsSync(join(stage, 'static', 'index.html'))) {
    throw new Error('staged publication has no static/index.html; refusing to install')
  }
  if (!existsSync(join(stage, 'app', 'page-info.json'))) {
    throw new Error('staged publication has no app/page-info.json; refusing to install')
  }
  const stagedIndexPath = join(stage, 'index.html')
  if (!existsSync(stagedIndexPath)) {
    throw new Error('staged publication has no index.html; refusing to install')
  }
  const stagedIndex = readFileSync(stagedIndexPath, 'utf8')
  const rootIndex = join(root, 'index.html')
  const rootExisted = existsSync(rootIndex)
  const rootPreserved = rootExisted && readFileSync(rootIndex, 'utf8') !== stagedIndex
  mkdirSync(root, { recursive: true })
  const stashed = []
  const installed = []
  try {
    for (const half of ['static', 'app']) {
      const live = join(root, half)
      if (existsSync(live)) {
        const stash = join(stage, `.${half}.prev`)
        renameSync(live, stash)
        stashed.push({ live, stash })
      }
      renameSync(join(stage, half), live)
      installed.push(half)
    }
    if (!rootExisted) {
      writeFileSync(rootIndex, stagedIndex)
    } else if (rootPreserved) {
      log(`[qmd] preserved existing ${rootIndex}; staged publication index not installed`)
    }
  } catch (error) {
    for (const half of installed) rmSync(join(root, half), { recursive: true, force: true })
    for (const { live, stash } of stashed.reverse()) {
      if (existsSync(stash)) renameSync(stash, live)
    }
    if (!rootExisted) rmSync(rootIndex, { force: true })
    throw error
  }
  for (const { stash } of stashed) rmSync(stash, { recursive: true, force: true })
  return {
    staticDir: join(root, 'static'),
    appDir: join(root, 'app'),
    rootIndex: !rootExisted ? 'installed' : rootPreserved ? 'preserved-existing' : 'already-installed',
  }
}

export async function assembleCoursePublication(courseDir, indexFile, renderedDir, outputDir, assembleStatic, appSpec = null) {
  if (typeof assembleStatic !== 'function') throw new Error('course publication requires the existing static compiler')
  const root = resolve(outputDir)
  if (pathsOverlap(root, courseDir) || pathsOverlap(root, renderedDir)) {
    throw new Error('publication output must be separate from the course source and shared render')
  }
  const staticDir = join(root, 'static')
  const appDir = join(root, 'app')
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })

  await assembleStatic({ courseDir, renderedDir, outputDir: staticDir, membership: await deriveCourseBookSpec(courseDir) })
  if (!existsSync(join(staticDir, 'index.html'))) {
    throw new Error('static compiler produced no index.html')
  }
  const app = await assembleCourseAppSite(courseDir, join(staticDir, 'index.html'), renderedDir, appDir, appSpec)
  moveAppBook(appDir, app)
  pruneStatic(staticDir, renderedDir, app)
  const pageFiles = app.pages.map(page => page.file)
  unwrapLinksToMissingFiles(staticDir, ['index.html', ...pageFiles])
  unwrapLinksToMissingFiles(appDir, pageFiles)
  writeFileSync(join(staticDir, 'page-info.json'), `${JSON.stringify(app.pages, null, 2)}\n`)
  writeFileSync(join(staticDir, 'toc.json'), readFileSync(join(appDir, 'toc.json')))
  writeFileSync(join(root, 'index.html'), ROOT_REDIRECT)
  // Last: every earlier step reads and rewrites real files, and the links
  // below would alias those rewrites into the app tree. Linking after the
  // manifests are final keeps the app tree the one real copy.
  const links = linkIdenticalStaticToApp(staticDir, appDir)
  return { app, staticDir, appDir, links }
}

export function seedCoursePublicationRender(publicationDir, renderedDir) {
  const appDir = join(publicationDir, 'app')
  const bookDir = join(appDir, 'book')
  if (!existsSync(bookDir)) return false
  cpSync(appDir, renderedDir, { recursive: true, force: true })
  renameSync(join(renderedDir, 'book'), join(renderedDir, '_book'))
  return true
}

export async function buildCoursePublication({ courseDir, indexFile, outputDir, render, assembleStatic, appSpec = null, seedRender = null }) {
  if (typeof render !== 'function') throw new Error('buildCoursePublication requires one render function')
  const outputParent = dirname(resolve(outputDir))
  mkdirSync(outputParent, { recursive: true })
  const renderedDir = mkdtempSync(join(outputParent, '.course-render-'))
  try {
    const seeded = seedRender ? await seedRender(renderedDir) : null
    await render(renderedDir, { seeded })
    if (!existsSync(join(renderedDir, 'page-info.json'))) {
      throw new Error('the shared Quarto/TLDA render produced no page-info.json')
    }
    return await assembleCoursePublication(courseDir, indexFile, renderedDir, outputDir, assembleStatic, appSpec)
  } finally {
    rmSync(renderedDir, { recursive: true, force: true })
  }
}

export function publicationMetadata(outputDir) {
  return {
    app: JSON.parse(readFileSync(join(outputDir, 'app/page-info.json'), 'utf8')),
    static: JSON.parse(readFileSync(join(outputDir, 'static/page-info.json'), 'utf8')),
  }
}
