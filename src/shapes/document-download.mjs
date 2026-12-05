import { parseDocPlace } from '../../shared/doc-place.mjs'

async function metadataError(response) {
  const detail = await response.json().then(body => body?.error || body?.detail).catch(() => null)
  return new Error(detail || `The document source metadata could not be read (${response.status}).`)
}

// Every declared root of the project has one of these formats; a record that
// declares no roots predates them and answers by its own format.
const rootsAll = (info, ...formats) => Array.isArray(info?.documentRoots) && info.documentRoots.length > 0
  ? info.documentRoots.every(root => typeof root !== 'string' && formats.includes(root?.format))
  : formats.includes(info?.format)

export function displayedMarkdownSource(doc) {
  const tag = doc?.head?.querySelector('meta[name="tlda-markdown-source"]')
  if (!tag) return null
  const { file, partId, sha256, project, revision } = JSON.parse(decodeURIComponent(tag.content))
  if (typeof file !== 'string' || !/\.(md|markdown)$/i.test(file) || !/^[\da-f]{64}$/.test(sha256)) {
    throw new Error('The displayed Markdown did not identify its source bytes.')
  }
  if (project !== undefined && (typeof project !== 'string' || !project || !/^[\da-f]{40,64}$/.test(String(revision)))) {
    throw new Error('The displayed source Part did not identify its source project and revision.')
  }
  return { url: doc.URL, file, partId, sha256, ...(project !== undefined && { project, revision }) }
}

/**
 * Resolve the exact source of the displayed page.
 * @param {{url?: string, source?: string, project?: string, outputFile?: string, markdownColumn?: Record<string, unknown> | null, displayed?: ReturnType<typeof displayedMarkdownSource>}} input
 * @param {string} base
 * @param {typeof fetch} fetcher
 */
export async function documentDownloadTarget({ url = '', source = '', project = '', outputFile = '', markdownColumn = null, displayed }, base, fetcher = fetch) {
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
  if (column && !place?.version && !displayed) {
    throw new Error('The displayed Markdown has no source fingerprint. Reload the page before downloading it.')
  }
  if (displayed?.project) {
    // A source Part: another project's file, read at the revision shown.
    const frame = new URL(displayed.url)
    if (!place || !address || frame.origin !== address.origin || frame.pathname !== address.pathname || place.version
      || decodeURIComponent(place.file) !== `sources/${displayed.partId}.html`) {
      throw new Error('The displayed source Part and the requested page have different addresses.')
    }
    const href = new URL(`/api/projects/${encodeURIComponent(displayed.project)}/source/${encodeURIComponent(displayed.file)}`, base)
    href.searchParams.set('download', '1')
    href.searchParams.set('revision', displayed.revision)
    return { href: href.href, filename: displayed.file.slice(displayed.file.lastIndexOf('/') + 1), sha256: displayed.sha256 }
  }
  if (displayed) {
    const frame = new URL(displayed.url)
    if (!place || !address || frame.origin !== address.origin || frame.pathname !== address.pathname
      || place.version || (column && decodeURIComponent(place.project) !== column.materializedDoc)) {
      throw new Error('The displayed Markdown and the requested page have different addresses.')
    }
    const output = decodeURIComponent(place.file)
    const recorded = column?.materializedProjectPath || column?.sharedDocPath
    const recordedOutput = column?.materializedFile
    if (!displayed.partId && ((recorded && recorded !== displayed.file)
      || (recordedOutput && recordedOutput !== output && recordedOutput !== place.file))) {
      throw new Error('The filed Markdown source no longer matches the displayed page.')
    }
    const listing = await fetcher(`/api/projects/${place.project}/files?markdownOutput=${encodeURIComponent(output)}`)
    if (!listing.ok) throw await metadataError(listing)
    const matches = (await listing.json()).documents?.filter(doc => doc.outputFile === output)
    if (matches?.length !== 1 || matches[0].sourceFile !== displayed.file || matches[0].partId !== displayed.partId) {
      throw new Error('The displayed Markdown page has no unique current source file to download.')
    }
    if (displayed.partId) {
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(displayed.partId)
        || output !== displayed.file.replace(/\.(md|markdown)$/i, '.html')) {
        throw new Error('The displayed Markdown part does not match this page.')
      }
      const name = column?.sourceFileName || column?.materializedSourcePath || displayed.file
      const filename = String(name).split(/[/\\]/).pop()
      return { href: new URL(`/api/projects/${place.project}/parts/${displayed.partId}/markdown`, base).href,
        filename: filename && /\.(md|markdown)$/i.test(filename) ? filename : displayed.file.slice(displayed.file.lastIndexOf('/') + 1), sha256: displayed.sha256 }
    }
    source = displayed.file
  }
  const { owner, file, version } = await documentSourceFile({ url, source, project, outputFile, allowMainFile: !column }, base, fetcher)
  if (!displayed && !version && (column || displayed === null) && /\.(md|markdown)$/i.test(file)) {
    throw new Error('The displayed Markdown has no source fingerprint. Reload the page before downloading it.')
  }
  if (!file || file.startsWith('/') || file.split('/').some(part => !part || part === '..') || file.includes('\\')) throw new Error('This document has no identified source file to download.')
  const href = new URL(`/api/projects/${encodeURIComponent(owner)}/source/${encodeURIComponent(file)}`, base)
  href.searchParams.set('download', '1')
  if (version) href.searchParams.set('revision', version)
  return { href: href.href, filename: file.slice(file.lastIndexOf('/') + 1), ...(displayed && { sha256: displayed.sha256 }) }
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
      // A Markdown project: every declared root is a note.
      const linked = rootsAll(info, 'markdown', 'lean') && linkedMarkdownOutput
      const query = linked ? `?markdownOutput=${encodeURIComponent(linked)}` : ''
      const filesResponse = await fetcher(`/api/projects/${encodeURIComponent(owner)}/files${query}`)
      if (!filesResponse.ok) throw await metadataError(filesResponse)
      if (filesResponse.ok) {
        const listing = await filesResponse.json()
        file = listing.documents?.find(document => document.outputFile === (linked || rendered))?.sourceFile || ''
      }
    }
    if (!file && allowMainFile && !place?.version && (info.targets || []).length <= 1 && (rootsAll(info, 'pdf') || !rendered)) {
      // The paper the last build made, else the project's first declared root.
      const roots = Array.isArray(info.documentRoots) ? info.documentRoots.map(root => typeof root === 'string' ? root : root?.path).filter(Boolean) : []
      file = info.targets?.[0]?.mainFile || roots[0] || ''
    }
  }
  return { owner, file, version: place?.version || null }
}
