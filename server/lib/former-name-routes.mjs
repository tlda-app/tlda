// What a request under a renamed project's former name gets (S1's resolver):
// a read is redirected, in one hop, to the same path under the current name
// (308, so the method and body are kept); a write is refused with 409, naming
// the current name, and is never redirected. A name that is neither a project
// nor a former name passes through to the route, which answers 404 as before.
import { renamedToMessage } from '../../shared/project-renamed.mjs'

const READ = new Set(['GET', 'HEAD'])
// `/api/projects/<segment>` routes whose first segment is not a project name.
const PROJECT_ROUTE_LITERALS = new Set(['meta', 'history', 'health', 'events', 'archived', 'book-collections', 'lifecycle-reconciliation'])

function decodeSegment(segment) {
  try {
    const decoded = decodeURIComponent(segment)
    return /[/\\\0]/.test(decoded) || decoded === '.' || decoded === '..' ? null : decoded
  } catch { return null }
}

// The project name a path carries, and how to rebuild the path with another
// one. `mount` is the path prefix the middleware is mounted under.
export function projectNameInPath(mount, pathname) {
  const rest = pathname.split('/').slice(1)
  if (mount === '/api/ref-commit') {
    const match = /^([A-Za-z0-9][\w-]*)@([0-9a-f]{7,40})$/i.exec(decodeSegment(rest[0] || '') || '')
    if (!match || rest.length !== 1) return null
    return { name: match[1], with: to => `/${encodeURIComponent(to)}@${match[2]}` }
  }
  const name = decodeSegment(rest[0] || '')
  if (!name || (mount === '/api/projects' && PROJECT_ROUTE_LITERALS.has(name))) return null
  return { name, with: to => `/${[encodeURIComponent(to), ...rest.slice(1)].join('/')}` }
}

/**
 * @param mount            the prefix this middleware is mounted under
 * @param projectExists    async name => boolean (a cheap check of the current store)
 * @param resolveProjectName  async name => { current, former } | null
 * @param authorize        (req, res, next) middleware that must pass before a
 *                          former name's current name is told (the route's own
 *                          read check)
 */
export function createFormerNameRoutes({ mount, projectExists, resolveProjectName, authorize = (_req, _res, next) => next() }) {
  return async function formerNameRoute(req, res, next) {
    try {
      const target = projectNameInPath(mount, req.path)
      if (!target || await projectExists(target.name)) return next()
      let resolved
      try { resolved = await resolveProjectName(target.name) } catch { return next() }
      if (!resolved?.former) return next()
      const to = resolved.current
      authorize(req, res, () => {
        if (READ.has(req.method)) {
          const queryAt = req.originalUrl.indexOf('?')
          const query = queryAt < 0 ? '' : req.originalUrl.slice(queryAt)
          return res.redirect(308, `${req.baseUrl}${target.with(to)}${query}`)
        }
        res.status(409).json({ error: renamedToMessage(target.name, to), renamedTo: to })
      })
    } catch (error) { next(error) }
  }
}
