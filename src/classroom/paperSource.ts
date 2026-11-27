import { FILES_BASE, fetchManifest } from '../pageSource'
import type { UpstreamPassage } from './paperLeanSource'

// A published paper's own files, read relative to its snapshot.
export interface PaperPage { file: string; width: number; height: number }
export interface PaperReference { page: number; name?: string }
export interface Paper { project: string; title: string; target: string; revision: string; pages: PaperPage[]; references: Record<string, PaperReference>
  /** Other projects' passages this snapshot carries for author mappings (upstream.json). */
  upstream: UpstreamPassage[] }

/**
 * Why a cited range cannot be shown as exact against the cited file's text, or
 * null when it can. A final newline ends the last line rather than starting
 * another, so a three-line file ending in a newline has lines 1-3.
 */
export function citedRangeFault(entry: { path: string; startLine: number; endLine: number }, text: string): string | null {
  const lastLine = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
  if (entry.startLine < 1 || entry.startLine > entry.endLine || entry.endLine > lastLine)
    return `The paper cites lines ${entry.startLine}–${entry.endLine} of ${entry.path}, which has ${lastLine} lines; the citation is not shown as exact.`
  return null
}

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
  // Each label the paper's Lean refers to: its page, and what \Cref prints.
  const listed = JSON.parse(await fetchText('references.json')) as Record<string, { page?: unknown; name?: unknown }>
  const upstream = JSON.parse(await fetchText('upstream.json')) as UpstreamPassage[]
  return { project: names[0], title: record.title || names[0], target: record.targets?.[0]?.texBase || 'main',
    revision: record.sourceRevision || '', pages: manifest.pages.map(({ file, width, height }: PaperPage) => ({ file, width, height })),
    references: Object.fromEntries(Object.entries(listed).filter(([, value]) => Number.isSafeInteger(value?.page))
      .map(([label, value]) => [label, { page: value.page as number, ...(typeof value.name === 'string' ? { name: value.name } : {}) }])),
    upstream: Array.isArray(upstream) ? upstream : [] }
}
