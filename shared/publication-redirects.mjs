import { posix } from 'node:path'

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
