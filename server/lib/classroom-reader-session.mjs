import { randomBytes } from 'node:crypto'
import { privatePageRefusalScript } from './private-page-capture.mjs'

export const EMBEDDED_CLASSROOM_COOKIE = '__Host-tlda_classroom_embedded'
export const CLASSROOM_SESSION_MS = 30 * 86400 * 1000

/** Explicit deployment-owned reader bases; absence leaves this transport off. */
export function classroomReaderUrls(value = []) {
  if (!Array.isArray(value)) throw new Error('classroomReaderUrls must be an array of HTTPS publication bases')
  return [...new Set(value.map(raw => {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/')) {
      throw new Error('classroomReaderUrls must contain HTTPS bases ending in / without credentials, query or fragment')
    }
    return url.href
  }))]
}

export function requestOrigin(req) {
  const protocol = String(req.headers?.['x-forwarded-proto'] || req.protocol || (req.socket?.encrypted ? 'https' : 'http')).split(',')[0].trim()
  return `${protocol}://${req.headers.host}`
}

export function cookieValue(req, name) {
  const part = String(req.headers?.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))
  try { return part ? decodeURIComponent(part.slice(name.length + 1)) : null } catch { return null }
}

export function approvedReaderOrigins(req) {
  return classroomReaderUrls(req.app?.locals?.classroomReaderUrls).map(base => new URL(base).origin)
}

/** No query or arbitrary Referer can authorize an embedded browser session. */
export function embeddedClassroomToken(req) {
  const origins = approvedReaderOrigins(req)
  if (!origins.length) return null
  const origin = req.headers?.origin
  if (origin) return origins.includes(origin) ? cookieValue(req, EMBEDDED_CLASSROOM_COOKIE) : null
  let referer
  try { referer = new URL(req.headers?.referer) } catch { return null }
  const readerFrame = req.headers?.['sec-fetch-dest'] === 'iframe' && origins.includes(referer.origin)
  // Page subresources do not carry the outer reader's Origin. This fallback
  // is scoped to private document GETs and never overrides a valid first-party
  // principal; the direct identity frame validates its session separately.
  const pageResource = req.method === 'GET' && String(req.originalUrl || req.url || '').startsWith('/docs/')
    && referer.origin === requestOrigin(req) && referer.pathname.startsWith('/docs/')
  if (!readerFrame && !pageResource) return null
  return cookieValue(req, EMBEDDED_CLASSROOM_COOKIE)
}

export function validatedReaderReturn(raw, bases) {
  const url = new URL(raw)
  if (!bases.some(base => {
    const declared = new URL(base)
    return declared.origin === url.origin && url.pathname === `${declared.pathname}app.html`
  }) || url.username || url.password || url.hash) throw new Error('The return URL is not a configured classroom reader entry')
  const allowed = new Set(['course', 'location', 'workspace', 'classroomLogin', 'marking'])
  if ([...url.searchParams.keys()].some(key => !allowed.has(key))) throw new Error('The return URL contains unsupported fields')
  if (url.searchParams.has('marking') && url.searchParams.get('marking') !== '1') throw new Error('The marking entry must use marking=1')
  return url.href
}

/** Credentialed CORS and Origin/CSRF checks apply only to configured transport. */
export function classroomReaderCors(bases) {
  const origins = classroomReaderUrls(bases).map(base => new URL(base).origin)
  return (req, res, next) => {
    const origin = req.headers.origin
    res.vary('Origin')
    res.set('Access-Control-Allow-Origin', origins.includes(origin) ? origin : '*')
    if (origins.includes(origin)) {
      res.set('Access-Control-Allow-Credentials', 'true')
      res.vary('Access-Control-Request-Private-Network')
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.set('Access-Control-Allow-Private-Network', 'true')
      }
    }
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS')
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-tlda-student-token, x-filename')
    const cookieAuth = cookieValue(req, EMBEDDED_CLASSROOM_COOKIE) || cookieValue(req, 'tlda_classroom_token')
    const explicitAuth = req.headers.authorization || req.headers['x-tlda-student-token'] || req.query?.classroomToken
    if (origins.length && cookieAuth && !explicitAuth && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      && origin !== requestOrigin(req) && !origins.includes(origin)) {
      return res.status(403).json({ error: 'Cookie-authenticated writes require the owning backend or configured reader Origin' })
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204)
    return next()
  }
}

export function classroomSocketOriginAllowed(req) {
  if (!cookieValue(req, EMBEDDED_CLASSROOM_COOKIE) && !cookieValue(req, 'tlda_classroom_token')) return true
  if (!approvedReaderOrigins(req).length) return true
  return req.headers.origin === requestOrigin(req) || approvedReaderOrigins(req).includes(req.headers.origin)
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
const jsonScript = value => JSON.stringify(value).replace(/</g, '\\u003c')

function privatePage(res, html, ancestors = "'none'", referrerPolicy = 'no-referrer', formAction = "'self'", title = 'Classroom login') {
  res.set('Cache-Control', 'private, no-store')
  res.set('Referrer-Policy', referrerPolicy)
  res.set('Content-Security-Policy', `frame-ancestors ${ancestors}; base-uri 'none'; form-action ${formAction}`)
  return res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>${html}`)
}

/** A configured reader can hear why capture failed without gaining document access. */
export function sendClassroomReaderRefusal(req, res, reason) {
  if (req.method !== 'GET' || req.headers?.['sec-fetch-dest'] !== 'iframe') return false
  const parentOrigins = approvedReaderOrigins(req)
  let parent, parts
  try {
    parent = new URL(req.headers.referer).origin
    parts = new URL(req.originalUrl || req.url, requestOrigin(req)).pathname.split('/').map(decodeURIComponent)
  } catch { return false }
  const file = parts.slice(3).join('/')
  if (!parentOrigins.includes(parent) || parts[1] !== 'docs' || parts[2] !== req.params?.name || !file.endsWith('.html')) return false
  const error = `HTTP 403 from the classroom document access check, observed ${new Date().toISOString()}: ${reason}`
  const policy = { parentOrigins: [parent], documentKey: req.params.name, file, error }
  res.status(403)
  privatePage(res, `<h1>Classroom document refused (HTTP 403)</h1><p>${escapeHtml(error)}</p>${privatePageRefusalScript(policy)}`, parent, 'no-referrer', "'none'", 'Classroom document refused')
  return true
}

/** Mounted ahead of the principal gate; GET never spends the handoff. */
export function installClassroomReaderSessionRoutes(router, { store, bases }) {
  bases = classroomReaderUrls(bases)
  if (!bases.length) return
  router.get('/courses/:courseId/instructor-handoff/confirm', (req, res) => {
    let returnTo
    try { returnTo = validatedReaderReturn(req.query.returnTo, bases) } catch (error) { return res.status(400).json({ error: error.message }) }
    if (new URL(returnTo).searchParams.get('course') !== req.params.courseId || typeof req.query.code !== 'string' || !req.query.code) {
      return res.status(400).json({ error: 'The handoff needs its course, code and configured return entry' })
    }
    // The form needs its same-origin Origin header for CSRF validation. A
    // no-referrer document makes browsers submit Origin: null; same-origin
    // preserves that header without leaking this handoff URL to the reader.
    // Chromium also applies form-action to the POST's redirect destination.
    // validatedReaderReturn remains the authority for the exact app endpoint.
    const target = new URL(returnTo)
    return privatePage(res, `<h1>Instructor login</h1><p>Sign in to this classroom and return to the reader.</p><form method="post"><input type="hidden" name="code" value="${escapeHtml(req.query.code)}"><input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}"><button type="submit">Sign in</button></form>`, "'none'", 'same-origin', `'self' ${target.origin}${target.pathname}`)
  })
  router.post('/courses/:courseId/instructor-handoff/confirm', (req, res) => {
    if (req.headers.origin !== requestOrigin(req) || !requestOrigin(req).startsWith('https://')) return res.status(403).json({ error: 'Sign in on the owning HTTPS backend' })
    let returnTo
    try { returnTo = validatedReaderReturn(req.body?.returnTo, bases) } catch (error) { return res.status(400).json({ error: error.message }) }
    if (new URL(returnTo).searchParams.get('course') !== req.params.courseId) return res.status(400).json({ error: 'The return entry names a different course' })
    const sessionToken = randomBytes(32).toString('hex'), embeddedSessionToken = randomBytes(32).toString('hex')
    const result = store.redeemInstructorBrowserHandoff({ courseId: req.params.courseId, transferCode: String(req.body?.code || ''), sessionToken, embeddedSessionToken })
    if (result.status !== 'redeemed') return res.status(result.status === 'used' ? 409 : result.status === 'expired' ? 410 : 404).json({ error: `Instructor handoff is ${result.status}` })
    // Existing browsers keep their first-party session. The freshly confirmed
    // browser establishes one only if it does not already hold one.
    if (!cookieValue(req, 'tlda_classroom_token')) res.append('Set-Cookie', `tlda_classroom_token=${sessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${CLASSROOM_SESSION_MS / 1000}`)
    res.append('Set-Cookie', `${EMBEDDED_CLASSROOM_COOKIE}=${embeddedSessionToken}; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=${CLASSROOM_SESSION_MS / 1000}`)
    res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer')
    return res.redirect(303, returnTo)
  })
  router.get('/identity-frame', (req, res) => {
    const parentOrigin = req.query.parentOrigin
    if (!bases.some(base => new URL(base).origin === parentOrigin)) return res.status(403).send('This reader origin is not configured.')
    const course = String(req.query.course || '')
    if (!course || !store.getCourse(course)) return res.status(400).send('A classroom course is required.')
    const script = `const target=${jsonScript(parentOrigin)};const course=${jsonScript(course)};const button=document.querySelector('button');const status=document.querySelector('p');
async function report(){const r=await fetch('./identity-session?course='+encodeURIComponent(course),{credentials:'include'});if(!r.ok)throw new Error('Sign in to this course on the owning backend first.');parent.postMessage({type:'tlda-classroom-storage-ready',course},target);status.textContent='Grading connected';button.hidden=true;}
button.onclick=async()=>{try{if(typeof document.requestStorageAccess!=='function')throw new Error('This browser does not provide Storage Access.');await document.requestStorageAccess();await report();}catch(e){status.textContent=e.message;}};
(async()=>{try{if(typeof document.hasStorageAccess==='function'&&await document.hasStorageAccess())await report();}catch(e){status.textContent=e.message;}})();`
    return privatePage(res, `<button type="button">Connect grading</button><p>Connect to access private grading.</p><script>${script}</script>`, parentOrigin)
  })
  router.get('/identity-session', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const instructor = store.instructorForBrowserSession(cookieValue(req, EMBEDDED_CLASSROOM_COOKIE))
    if (!instructor || instructor.courseId !== req.query.course) return res.status(401).json({ error: 'No embedded instructor session for this course' })
    return res.json({ ready: true })
  })
}
