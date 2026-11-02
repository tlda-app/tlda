import { publishedSolutionForAssignment, isSolutionFor } from '../../shared/classroom-publication-page.mjs'
import type { Assignment } from './api'
import type { ClassroomPage } from './ClassroomApp'

type Page = { file: string; width?: number; height?: number; title?: string; variant?: string; source?: { file?: string } }

/** Resolve the assignment within its declared document source, without substituting a handout. */
export async function solutionEntry(assignment: Assignment, {
  publicationBase, privateDocument, storeBase, fetchPage = fetch,
}: { publicationBase?: string; privateDocument?: string; storeBase: string; fetchPage?: typeof fetch }): Promise<ClassroomPage> {
  const documentKey = assignment.solutionsDocKey
  if (!documentKey || !assignment.bookPageFile) throw new Error('This homework has no recorded solution page.')
  const read = async (url: string, label: string) => {
    const response = await fetchPage(url)
    if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}.`)
    const type = response.headers.get('content-type') || '(no content type)'
    if (type.split(';')[0].trim().toLowerCase() !== 'application/json')
      throw new Error(`${label} returned HTTP ${response.status} with ${type}; recorded JSON metadata is required.`)
    try { return await response.json() }
    catch { throw new Error(`${label} returned invalid JSON metadata.`) }
  }
  const pageList = async (url: string, label: string): Promise<Page[]> => {
    const pages = await read(url, label)
    if (!Array.isArray(pages) || pages.some(page => !page || typeof page.file !== 'string'))
      throw new Error(`${label} is not a recorded page list.`)
    return pages
  }
  if (publicationBase && privateDocument !== documentKey) {
    const base = new URL(publicationBase)
    const manifest = await read(new URL('manifest.json', base).href, 'Published document metadata')
    if (!manifest?.documents || typeof manifest.documents !== 'object' || Array.isArray(manifest.documents))
      throw new Error('Published document metadata has no document identities.')
    if (Object.hasOwn(manifest.documents, documentKey)) {
      const pages = await pageList(new URL('page-info.json', base).href, 'Published solution metadata')
      const solution = publishedSolutionForAssignment(pages, assignment)
      if (!solution?.file) throw new Error(`No unique published solution is recorded for ${assignment.title}.`)
      const target = new URL(solution.file, base)
      const normalized = new URL(decodeURIComponent(target.pathname), target.origin)
      if (target.origin !== base.origin || !normalized.pathname.startsWith(new URL(decodeURIComponent(base.pathname), base.origin).pathname) || target.search || target.hash
        || solution.file.startsWith('/') || solution.file.includes('\\')) throw new Error('The recorded solution is outside this published reader.')
      return { documentKey, ...solution, file: solution.file, sourceUrl: target.href }
    }
  }
  const pages = await pageList(`${storeBase}/docs/${encodeURIComponent(documentKey)}/page-info.json`, 'The solution page metadata')
  const solution = publishedSolutionForAssignment(pages, assignment)
  if (!solution && pages.some(page => isSolutionFor(page, assignment))) throw new Error('The recorded private solution is ambiguous.')
  let recorded = solution
  // A native QMD handout also has an exact file match. Only the retained
  // HTML/identity contract establishes the older one-page solution case.
  if (!recorded && pages.length === 1 && pages[0].file === assignment.bookPageFile.replace(/^_book\//, '')) {
    const manifest = await read(`${storeBase}/docs/${encodeURIComponent(documentKey)}/document-manifest.json`, 'The private solution rendering metadata')
    if (manifest?.source?.format === 'html' && manifest.source.renderer === 'identity'
      && manifest.document?.format === 'html' && manifest.pages?.length === 1 && manifest.pages[0].file === pages[0].file)
      recorded = pages[0]
  }
  if (!recorded?.file) throw new Error('The recorded solution page is not available to this reader.')
  return { documentKey, ...recorded, file: recorded.file }
}
