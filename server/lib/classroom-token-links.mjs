// A private Classroom page opened with `?classroomToken=` carries its reader's
// identity in its own address only. Its stylesheets, scripts and figures are
// relative links fetched without it, and the cookie the server sets alongside
// is not sent when the page is framed by the course site (a different site),
// so every one of them was refused: a student's handed-in work opened with no
// styling and no figures. The page's relative links carry the same token the
// page itself was opened with, which reveals nothing the address did not.

const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#|\?)/i

function withToken(link, token) {
  if (!link || ABSOLUTE.test(link)) return link
  const hash = link.indexOf('#')
  const path = hash < 0 ? link : link.slice(0, hash)
  const fragment = hash < 0 ? '' : link.slice(hash)
  if (/[?&]classroomToken=/.test(path)) return link
  return `${path}${path.includes('?') ? '&' : '?'}classroomToken=${encodeURIComponent(token)}${fragment}`
}

/** `html` with every relative `src` and `href` attribute carrying `token`. */
export function carryClassroomTokenOnRelativeLinks(html, token) {
  if (!token) return html
  return String(html).replace(/(\s(?:src|href)\s*=\s*)(["'])([^"']*)\2/gi,
    (whole, attribute, quote, link) => `${attribute}${quote}${withToken(link, token)}${quote}`)
}

/**
 * `js` with every relative module specifier (`from './x.js'`, `import('./x.js')`)
 * carrying `token`. Quarto's own page script imports its tab support this way,
 * and a refused import stops the whole module, callouts and all.
 */
export function carryClassroomTokenOnRelativeImports(js, token) {
  if (!token) return js
  return String(js).replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.\.?\/[^"']*)\2/g,
    (whole, keyword, quote, link) => `${keyword}${quote}${withToken(link, token)}${quote}`)
}

/**
 * `css` with every relative `url(...)` and `@import` carrying `token`: a
 * stylesheet's fonts and images are fetched relative to it, without the token
 * its own address carried.
 */
export function carryClassroomTokenInStylesheet(css, token) {
  if (!token) return css
  return String(css)
    .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, quote, link) => `url(${quote}${withToken(link.trim(), token)}${quote})`)
    .replace(/(@import\s+)(["'])([^"']+)\2/g, (whole, keyword, quote, link) => `${keyword}${quote}${withToken(link, token)}${quote}`)
}
