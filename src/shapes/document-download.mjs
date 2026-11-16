import { parseDocPlace } from '../../shared/doc-place.mjs'

async function metadataError(response) {
  const detail = await response.json().then(body => body?.error || body?.detail).catch(() => null)
  return new Error(detail || `The document source metadata could not be read (${response.status}).`)
}

/** Resolve the document's source identity; rendered filename suffixes are not source metadata. */
export async function documentDownloadTarget({ url = '', source = '', project = '', outputFile = '' }, base, fetcher = fetch) {
  const address = url ? new URL(url, base) : null
  if (address && address.origin !== new URL(base).origin) throw new Error('This document has no local source download.')
  if (address?.pathname === '/api/file' && address.searchParams.get('path')) {
    address.searchParams.delete('render')
    address.searchParams.set('download', '1')
    const file = address.searchParams.get('path')
    return { href: address.href, filename: file.slice(file.lastIndexOf('/') + 1) }
  }
  const direct = address?.pathname.match(/^\/api\/projects\/([^/]+)\/source\/(.+)$/)
  if (direct) {
    address.searchParams.set('download', '1')
    address.searchParams.delete('render')
    const file = decodeURIComponent(direct[2])
    return { href: address.href, filename: file.slice(file.lastIndexOf('/') + 1) }
  }
  const { owner, file, version } = await documentSourceFile({ url, source, project, outputFile }, base, fetcher)
  if (!file || file.startsWith('/') || file.split('/').some(part => !part || part === '..') || file.includes('\\')) throw new Error('This document has no identified source file to download.')
  const href = new URL(`/api/projects/${encodeURIComponent(owner)}/source/${encodeURIComponent(file)}`, base)
  href.searchParams.set('download', '1')
  if (version) href.searchParams.set('revision', version)
  return { href: href.href, filename: file.slice(file.lastIndexOf('/') + 1) }
}

/**
 * The project source file a rendered page was built from: its project, the
 * file ('' when nothing names one) and the past build it belongs to, if any.
 */
export async function documentSourceFile({ url = '', source = '', project = '', outputFile = '' }, base, fetcher = fetch) {
  const address = url ? new URL(url, base) : null
  const place = address && parseDocPlace(address.pathname)
  const owner = place?.project || project
  if (!owner) throw new Error('This document has no source file to download.')
  let file = place?.version ? '' : source
  if (!file) {
    const response = await fetcher(`/api/projects/${encodeURIComponent(owner)}?include=page-info`)
    if (!response.ok) throw await metadataError(response)
    const info = await response.json()
    const rendered = place?.file || outputFile
    const pages = !place?.version && Array.isArray(info.pageInfo) ? info.pageInfo : []
    file = pages.find(page => page.file === rendered)?.source?.file || ''
    if (!file && rendered) {
      const pageResponse = await fetcher(`/docs/${encodeURIComponent(owner)}/${place?.version ? `history/shadow-${encodeURIComponent(place.version)}/quarto/` : ''}page-info.json`)
      if (pageResponse.ok) {
        const list = await pageResponse.json()
        if (Array.isArray(list)) file = list.find(page => page.file === rendered)?.source?.file || ''
      }
    }
    if (!file && !place?.version && rendered) {
      const filesResponse = await fetcher(`/api/projects/${encodeURIComponent(owner)}/files`)
      if (!filesResponse.ok) throw await metadataError(filesResponse)
      if (filesResponse.ok) {
        const listing = await filesResponse.json()
        file = listing.documents?.find(document => document.outputFile === rendered)?.sourceFile || ''
      }
    }
    if (!file && !place?.version && (info.targets || []).length <= 1 && (info.format === 'pdf' || !rendered)) file = info.mainFile || ''
  }
  return { owner, file, version: place?.version || null }
}
