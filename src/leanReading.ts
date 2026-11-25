import { matchReadingQuotes, parseSymbolicBlocks, texReadingScopes } from '../shared/symbolic-reading.mjs'

export interface ReadingEntry {
  path: string; sha256: string; file: string; paperSha256: string; label: string; part: string
  startLine: number; endLine: number; paperLine: number; y: number | null; anchor: string
  status: 'matched' | 'differs' | 'unplaced' | 'commentary'
}
export interface ReadingPage {
  project: string; root: string; target: string; page: number; revision: string; sourceRevision: string; input: string; dvi: string; entries: ReadingEntry[]
}
export interface PaperLink extends Omit<ReadingPage, 'entries'> {
  entry: ReadingEntry; shapeId: string
}
const hash = /^[0-9a-f]{40}$/
const digest = /^[0-9a-f]{64}$/
const pathOK = (s: unknown) => typeof s === 'string' && !s.includes('\\') && s.split('/').every(p => p && p !== '..' && p !== '.')
export function readingPage(project: string, svg?: string, columnVersion?: string): ReadingPage | null {
  if (!svg?.includes('<metadata id="tlda-lean-reading">')) return null
  try {
    const xml = new DOMParser().parseFromString(svg, 'image/svg+xml')
    const records = Array.from(xml.documentElement.children).filter(el => el.localName === 'metadata' && el.id === 'tlda-lean-reading')
    if (xml.documentElement.localName !== 'svg' || records.length !== 1) return null
    const p = JSON.parse(records[0].textContent || '') as ReadingPage
    if (!project || p.project !== project || !hash.test(p.revision) || !hash.test(p.sourceRevision) || !hash.test(p.input) || !digest.test(p.dvi)
      || (columnVersion && !p.revision.startsWith(columnVersion)) || !pathOK(p.root) || !p.target
      || !Number.isSafeInteger(p.page) || p.page < 1 || !Array.isArray(p.entries)) return null
    if (!p.entries.every(e => pathOK(e.path) && /^checks\/.+\/.+\.lean$/.test(e.path) && pathOK(e.file)
      && digest.test(e.sha256) && digest.test(e.paperSha256) && e.label && Number.isSafeInteger(e.startLine) && e.startLine > 0
      && Number.isSafeInteger(e.paperLine) && e.paperLine > 0 && (Number.isFinite(e.y) || (e.y === null && e.anchor)))) return null
    return p
  } catch { return null }
}
export function paperLink(page: ReadingPage, entry: ReadingEntry, shapeId: string): PaperLink {
  const { entries: _, ...identity } = page
  return { ...identity, entry, shapeId }
}
export function pinnedSourceUrl(link: PaperLink, file = link.entry.path) {
  return `/api/projects/${encodeURIComponent(link.project)}/history/shadow/source?${new URLSearchParams({ version: link.revision, file })}`
}
async function sourceText(link: PaperLink, file: string, sha: string, request: typeof fetch, signal?: AbortSignal) {
  const res = await request(pinnedSourceUrl(link, file), { signal })
  if (!res.ok) throw new Error(`${file} at ${link.revision.slice(0, 7)} could not be read (HTTP ${res.status}).`)
  const record = await res.json()
  if (record.project !== link.project || record.version !== link.revision || record.input !== link.input || record.sourceRevision !== link.sourceRevision || record.file !== file
    || typeof record.content !== 'string') throw new Error(`The pinned input for ${file} is unavailable.`)
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(record.content)))
  if (Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') !== sha) throw new Error(`Source digest differs for ${file}.`)
  return { text: record.content as string, timestamp: Number.isFinite(record.timestamp) ? Number(record.timestamp) : undefined }
}
export async function readCompanion(link: PaperLink, request: typeof fetch, signal?: AbortSignal) {
  const entry = link.entry
  const { text, timestamp } = await sourceText(link, entry.path, entry.sha256, request, signal)
  const block = parseSymbolicBlocks(text).find(b => b.label === entry.label && b.startLine === entry.startLine && b.endLine === entry.endLine)
  if (!block) throw new Error(`The pinned block in ${entry.path} could not be located.`)
  return { text, block, timestamp }
}
export interface LocatedQuote {
  line: number; quote: string; paperText?: string
  paperChanges?: { start: number; end: number }[]; quoteChanges?: { start: number; end: number }[]
}
export async function readQuote(link: PaperLink, quotes: {quote: string; line: number}[], request: typeof fetch, signal?: AbortSignal): Promise<{ status: string; reason: string | null; quotes: LocatedQuote[] }> {
  const entry = link.entry
  const { text } = await sourceText(link, entry.file, entry.paperSha256, request, signal)
  const scope = texReadingScopes(text)
  const definitions = scope.labels.filter(item => item.label === entry.label)
  if (definitions.length !== 1) throw new Error('The defining label is ambiguous in this input.')
  return matchReadingQuotes(scope.text, definitions[0].ranges, quotes)
}
// Check on activation as well as render: a column can change while its card
// stays open. Only the same local page, defining line and build may take focus.
export function returnEntry(link: PaperLink, displayed: ReadingPage | null) {
  if (!displayed || !(['project','revision','sourceRevision','input','root','target','page'] as const).every(k => displayed[k] === link[k])) return null
  const matches = displayed.entries.filter(e => e.path === link.entry.path && e.sha256 === link.entry.sha256 && e.label === link.entry.label
    && e.endLine === link.entry.endLine && e.paperSha256 === link.entry.paperSha256 && e.startLine === link.entry.startLine && e.file === link.entry.file && e.paperLine === link.entry.paperLine && e.part === link.entry.part)
  return matches.length === 1 ? matches[0] : null
}

// The viewBox is read from this displayed SVG. An unmapped definition can
// still use the compiled hyperref destination on the same page.
export function readingFraction(svg: SVGSVGElement, entry: ReadingEntry) {
  const vb = svg.getAttribute('viewBox')?.trim().split(/[ ,]+/).map(Number)
  if (vb?.length !== 4 || !(vb[3] > 0)) return null
  let y = entry.y
  if (y === null) {
    const destinations = Array.from(svg.querySelectorAll('view')).filter(v => v.id === entry.anchor)
    if (destinations.length !== 1) return null
    const position = destinations[0].getAttribute('viewBox')?.trim().split(/[ ,]+/).map(Number)
    if (!position || position.length !== 4) return null
    y = position[1]
  }
  const fraction = (y - vb[1]) / vb[3]
  return Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null
}
