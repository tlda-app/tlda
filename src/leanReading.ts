import { matchReadingQuotes, parseSymbolicBlocks, readingsInHeader, texReadingScopes } from '../shared/symbolic-reading.mjs'

export interface ReadingEntry {
  path: string; sha256: string; file: string; paperSha256: string; label: string; part: string
  startLine: number; endLine: number; passageLine?: number; paperLine: number; y: number | null; anchor: string
  status: 'matched' | 'differs' | 'unplaced' | 'commentary'
  /** The claim's Lean endpoint status, from the companion's check record. */
  check?: LeanCheck
}
/** shared/lean-check-record.mjs leanCheckStatus: evidence of one Lean run, never authority. */
export interface LeanCheck {
  status: 'not-checked' | 'stale' | 'check-failed' | 'partial' | 'checked'
  label: string; name: string | null; statement: string | null; assumes: string[]; admitted: boolean; part: string | null; error: string | null
  toolchain: string | null; checkedRevision: string | null; checkedSha256: string | null; checkedAt: string | null
  currentSha256: string; currentRevision: string | null
  /** The author's `-- uses:` mappings: statements, not evidence; no checked revision. */
  mappings?: Array<{ project: string; label: string; declaration: string | null }>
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
// Only report recognized history-route failures. Its raw error can include
// Git command lines, host paths or file contents.
async function historyError(response: Response) {
  if (!response.headers?.get('content-type')?.includes('application/json')) return ''
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = '', size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 2048) return ''
      text += decoder.decode(value, { stream: true })
    }
    const message = JSON.parse(text + decoder.decode())?.error
    if (typeof message !== 'string') return ''
    if (message === 'Project not found') return ' Project not found.'
    if (/does not exist in|exists on disk, but not in/.test(message)) return ' The requested file is absent from the historical input.'
    if (/ambiguous|multiple producing/i.test(message)) return ' The historical input is ambiguous.'
    if (/unknown revision|unknown version|bad object|not a valid object/i.test(message)) return ' The historical revision was not found.'
    return ''
  } catch { return '' } finally { void reader.cancel().catch(() => {}); reader.releaseLock() }
}
async function textDigest(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}
async function sourceText(link: PaperLink, file: string, sha: string, request: typeof fetch, signal?: AbortSignal) {
  const location = `GET /api/projects/${encodeURIComponent(link.project)}/history/shadow/source · ${file} at ${link.revision}`
  const issue = (detail: string) => new Error(`${detail} Observed ${new Date().toISOString()} at ${location}.`)
  let res: Response
  try { res = await request(pinnedSourceUrl(link, file), { signal }) }
  catch (error) { if (signal?.aborted) throw error; throw issue('The history request did not return an HTTP response.') }
  if (!res.ok) throw issue(`HTTP ${res.status}.${await historyError(res)}`)
  let record
  try { record = await res.json() } catch { throw issue('The history response could not be decoded as JSON.') }
  const differences = []
  const expected = { project: link.project, version: link.revision, input: link.input, sourceRevision: link.sourceRevision, file }
  for (const [field, value] of Object.entries(expected)) {
    const returned = record?.[field]
    if (returned === value) continue
    // Unexpected filenames and project names can contain arbitrary text.
    const observed = typeof returned !== 'string' ? '(missing or invalid)'
      : ['version','input','sourceRevision'].includes(field) && hash.test(returned) ? returned : 'SHA-256 ' + await textDigest(returned)
    differences.push(`${field} expected ${value}, returned ${observed}`)
  }
  if (differences.length) throw issue(`Historical source identity mismatch. ${differences.join('. ')}.`)
  if (typeof record.content !== 'string') throw issue('The history response contained no source text.')
  const actual = await textDigest(record.content)
  if (actual !== sha) throw issue(`Source digest differs. Expected SHA-256 ${sha}, returned ${actual}.`)
  return { text: record.content as string, timestamp: Number.isFinite(record.timestamp) ? Number(record.timestamp) : undefined }
}
export async function readCompanion(link: PaperLink, request: typeof fetch, signal?: AbortSignal) {
  const entry = link.entry
  const { text, timestamp } = await sourceText(link, entry.path, entry.sha256, request, signal)
  const header = parseSymbolicBlocks(text).find(b => b.label === entry.label && b.startLine <= entry.startLine && b.endLine >= entry.endLine)
  // Older published links address the entire header, including all its proofs.
  const block = header?.startLine === entry.startLine && header.endLine === entry.endLine ? header
    : header && readingsInHeader(header).find(b => b.startLine === entry.startLine && b.endLine === entry.endLine)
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
