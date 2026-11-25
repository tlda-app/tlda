import { parseDocPlace } from '../../shared/doc-place.mjs'

async function metadataError(response) {
  const detail = await response.json().then(body => body?.error || body?.detail).catch(() => null)
  return new Error(detail || `The document source metadata could not be read (${response.status}).`)
}

/**
 * Resolve the exact source of the displayed page.
 * @param {{url?: string, source?: string, project?: string, outputFile?: string, markdownColumn?: Record<string, unknown> | null}} input
 * @param {string} base
 * @param {typeof fetch} fetcher
 */
export async function documentDownloadTarget({ url = '', source = '', project = '', outputFile = '', markdownColumn = null }, base, fetcher = fetch) {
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
  const place = address && parseDocPlace(address.pathname)
  const column = markdownColumn?.temporaryMarkdownColumn === true ? markdownColumn : null
  let linkedMarkdownOutput = ''
  if (column && place && !place.version && decodeURIComponent(place.project) === column.materializedDoc) {
    const output = decodeURIComponent(place.file)
    if (output === column.materializedFile) {
      // /parts returns the accepted branch path. The sender's path and the
      // rendered filename can both differ from the file this column reads.
      const accepted = column.materializedProjectPath || column.sharedDocPath
      source = typeof accepted === 'string' ? accepted : ''
      if (!source) linkedMarkdownOutput = output
    } else {
      // A shared upload first renders a manifest-owned UUID part outside
      // source/. Existing columns already carry that part's exact route.
      const part = /^parts\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.html$/i.exec(output)
      if (part) {
        const filename = String(column.sourceFileName || column.materializedSourcePath || '').split(/[/\\]/).pop()
        return {
          href: new URL(`/api/projects/${place.project}/parts/${part[1]}/markdown`, base).href,
          filename: filename && /\.(md|markdown)$/i.test(filename) ? filename : `${part[1]}.md`,
        }
      }
    }
  }
  const { owner, file, version } = await documentSourceFile({ url, source, project, outputFile, allowMainFile: !column, linkedMarkdownOutput }, base, fetcher)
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
export async function documentSourceFile({ url = '', source = '', project = '', outputFile = '', allowMainFile = true, linkedMarkdownOutput = '' }, base, fetcher = fetch) {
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
      const linked = info.format === 'markdown' && linkedMarkdownOutput
      const query = linked ? `?markdownOutput=${encodeURIComponent(linked)}` : ''
      const filesResponse = await fetcher(`/api/projects/${encodeURIComponent(owner)}/files${query}`)
      if (!filesResponse.ok) throw await metadataError(filesResponse)
      if (filesResponse.ok) {
        const listing = await filesResponse.json()
        file = listing.documents?.find(document => document.outputFile === (linked || rendered))?.sourceFile || ''
      }
    }
    if (!file && allowMainFile && !place?.version && (info.targets || []).length <= 1 && (info.format === 'pdf' || !rendered)) file = info.mainFile || ''
  }
  return { owner, file, version: place?.version || null }
}
