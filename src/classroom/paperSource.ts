import { FILES_BASE, fetchManifest } from '../pageSource'

// A published paper's own files, read relative to its snapshot.
export interface PaperPage { file: string; width: number; height: number }
export interface Paper { project: string; title: string; target: string; revision: string; pages: PaperPage[] }

export const fileUrl = (path: string) => `${FILES_BASE}${path.split('/').map(encodeURIComponent).join('/')}`

export async function fetchText(path: string, signal?: AbortSignal) {
  const response = await fetch(fileUrl(path), { signal, redirect: 'error' })
  if (!response.ok) throw new Error(`The published file ${path} returned HTTP ${response.status}.`)
  return response.text()
}

export async function openPaper(): Promise<Paper> {
  const documents = await fetchManifest()
  const names = Object.keys(documents)
  if (names.length !== 1) throw new Error('This published paper does not name one document.')
  const record = documents[names[0]] as { title?: string; targets?: { texBase?: string }[]; sourceRevision?: string }
  const manifest = JSON.parse(await fetchText('document-manifest.json'))
  if (manifest?.view?.kind !== 'svg-pages' || !Array.isArray(manifest.pages)) throw new Error('This publication is not a paged paper.')
  return { project: names[0], title: record.title || names[0], target: record.targets?.[0]?.texBase || 'main',
    revision: record.sourceRevision || '', pages: manifest.pages.map(({ file, width, height }: PaperPage) => ({ file, width, height })) }
}
