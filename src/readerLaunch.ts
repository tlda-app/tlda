// The manifest launches through a dedicated URL. A bookmark, shared link or
// request for the project index keeps its own destination.
export function isReaderLaunch(url: URL) {
  return url.pathname === '/' && url.search === '?resume=1' && !url.hash
}

const lastProjectKey = 'tlda:last-reader-project'

export function lastReaderProject(): string | null {
  try { return localStorage.getItem(lastProjectKey) } catch { return null }
}

export function rememberReaderProject(project: string | null) {
  try {
    if (project) localStorage.setItem(lastProjectKey, project)
    else localStorage.removeItem(lastProjectKey)
  } catch { /* Storage can be unavailable in a private window. */ }
}
