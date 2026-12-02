import { getReadToken, getServerUrl } from '../../shared/config.mjs'
import { boundProjectSet, resolveBookMember } from './book-collections.mjs'

/** Read the existing member owners at their observed accepted revisions. */
export async function readAcceptedCourseSources({
  serverUrl = getServerUrl(), token = getReadToken(),
  boundProjects = boundProjectSet(), fetchImpl = fetch,
  previewCourse = null,
} = {}) {
  // The source server owns admission. An ungated writing deployment needs no
  // bearer; a gated one refuses this same request when no credential is held.
  const headers = token ? { Authorization: `Bearer ${token}` } : {}
  const listing = await fetchImpl(new URL('/api/projects', serverUrl), { headers, signal: AbortSignal.timeout(15000) })
  if (!listing.ok) throw new Error(`Ready-material project read returned HTTP ${listing.status}: ${await listing.text()}`)
  const { projects } = await listing.json()
  if (!Array.isArray(projects)) throw new Error('Ready-material project read returned no project records')
  const records = new Map(projects.map(record => [record.name, record]))
  const previewRecord = previewCourse ? records.get(previewCourse) : null
  if (previewCourse && !(previewRecord?.pickerParent === null || typeof previewRecord?.pickerParent === 'string')) {
    throw new Error(`Preview course ${previewCourse} has no unambiguous checkout relationship; nothing was prepared`)
  }
  const course = previewCourse ? previewRecord.pickerParent || previewCourse : null
  const sources = {}
  const previewRoots = []
  for (const record of projects) {
    if (previewCourse && record.name !== previewCourse && record.name !== course && record.pickerParent !== course) continue
    const roots = new Set([record.mainFile, ...(record.documentRoots || []).map(entry => typeof entry === 'string' ? entry : entry?.path)])
    let observedRevision
    for (const root of roots) {
      if (typeof root !== 'string' || !/\.qmd$/i.test(root)) continue
      // The course's own roots are the course, not a member. A member is named
      // by its file (`index.qmd` -> `index`), so once the course project was
      // renamed (index -> qtm285-book, Nov 21) its index.qmd resolved to the
      // archived item `index`, was dropped, and every preview pass refused.
      if (!course || record.name !== course) {
        const owner = resolveBookMember(root, { records, boundProjects })
        if (owner.name !== record.name || owner.state !== 'linked') continue
      }
      if (observedRevision === undefined) {
        const head = await fetchImpl(new URL(`/api/projects/${encodeURIComponent(record.name)}/source-head`, serverUrl), {
          headers, signal: AbortSignal.timeout(15000),
        })
        if (!head.ok) throw new Error(`Ready-material source head ${record.name} returned HTTP ${head.status}: ${await head.text()}`)
        observedRevision = (await head.json()).revision
        if (observedRevision !== null && !/^[a-f0-9]{40}$/.test(observedRevision || '')) {
          throw new Error(`Ready-material source ${record.name}/${root} has no observed accepted revision`)
        }
      }
      if (observedRevision === null) {
        sources[root] = null
        continue
      }
      const response = await fetchImpl(new URL(`/api/projects/${encodeURIComponent(record.name)}/source/${encodeURIComponent(root)}`, serverUrl), {
        headers, signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) throw new Error(`Ready-material source ${record.name}/${root} at ${observedRevision} returned HTTP ${response.status}: ${await response.text()}`)
      const returnedRevision = response.headers.get('x-tlda-source-revision')
      if (returnedRevision !== observedRevision) {
        throw new Error(`Ready-material source ${record.name}/${root} changed revision: observed ${observedRevision}, returned ${returnedRevision || '(unversioned)'}. Nothing was prepared.`)
      }
      sources[root] = await response.text()
      if (previewCourse && record.name !== previewCourse && record.name !== course && !/(?:[.-]solutions)\.qmd$/i.test(root)) previewRoots.push(root)
    }
  }
  return previewCourse ? { sources, previewRoots } : sources
}
