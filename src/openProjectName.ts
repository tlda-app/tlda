import { presentationRoute } from './presentationRoute'

/**
 * The project open in this tab, for client paths that POST to
 * /api/projects/:name/... — chip opens, pill drops, materializations.
 *
 * Three sources, in order, because the URL is not the only way a project
 * gets open: a document picked in-app, a pathname route
 * (/docs/<project>/app/...), or a book/classroom surface can all leave
 * ?project= absent while the app knows exactly what is open. Reading the
 * query param alone made every chip click in such a tab fail with
 * "no open document" before contacting the server (2026-10-06: six clicks,
 * six toasts, zero POSTs).
 *
 * 1. The caller's project context (ProjectContext) — the document actually
 *    on canvas. Always right when the caller has it.
 * 2. ?project= — bookmarks, agent probes, and tabs that loaded from it.
 * 3. The pathname route's project — /docs/<project>/app|static/... tabs.
 */
export function resolveOpenProjectName(args: {
  contextName?: string | null
  search?: string
  pathname?: string
}): string | null {
  const { contextName = null, search = '', pathname = '' } = args
  if (contextName) return contextName
  let fromQuery: string | null = null
  try {
    fromQuery = new URLSearchParams(search).get('project')
  } catch {
    fromQuery = null
  }
  if (fromQuery) return fromQuery
  return presentationRoute(pathname, search)?.project || null
}

/** Window-bound convenience: context name plus this tab's URL. */
export function openProjectName(contextName?: string | null): string | null {
  if (typeof window === 'undefined') return contextName || null
  return resolveOpenProjectName({
    contextName,
    search: window.location.search,
    pathname: window.location.pathname,
  })
}
