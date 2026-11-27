/**
 * A project's name can change (POST /api/projects/:name/rename). The server
 * answers a read under a former name with a 308 to the current one, so the
 * project record fetched for any name carries the name it has now; and it
 * tells open clients `project-renamed {from, to}`. These are the two places a
 * tab learns its project's current name.
 */

/** The current name of `name`: itself, or the name its project has now. */
export async function currentProjectName(name: string, base = '', fetchImpl: typeof fetch = fetch): Promise<string> {
  try {
    const response = await fetchImpl(`${base}/api/projects/${encodeURIComponent(name)}`)
    if (!response.ok) return name
    const record = await response.json()
    return typeof record?.name === 'string' && record.name ? record.name : name
  } catch {
    return name
  }
}

/** This tab's URL with `?project=` moved from `from` to `to`, or null when it does not name `from`. */
export function urlWithRenamedProject(href: string, from: string, to: string): string | null {
  const url = new URL(href)
  if (url.searchParams.get('project') !== from) return null
  url.searchParams.set('project', to)
  return url.toString()
}
