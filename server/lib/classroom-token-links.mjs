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
