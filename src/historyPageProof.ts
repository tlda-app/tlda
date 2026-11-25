import type { Editor, TLShapeId } from 'tldraw'
import { getSvgText, subscribeSvgText } from './stores/svgTextStore'

export interface PageProof {
  pane: 'historical' | 'current'
  page: number
  sha256: string
}

type Pages = readonly { shapeId: TLShapeId }[]
interface PageShape { id: TLShapeId; type: string; props: { compareRef?: string; pageIndex?: number } }
type DiffShape = Parameters<Editor['createShapes']>[0][number] & { id: TLShapeId }
export interface DiffPageResult { page: number; proofs: PageProof[]; shapes: DiffShape[] }

function historicalRows(editor: Editor, version: string) {
  const rows = new Map<number, PageShape | null>()
  for (const s of editor.getCurrentPageShapes() as PageShape[]) {
    if (s.type !== 'svg-page' || s.props.compareRef !== version || s.props.pageIndex === undefined ||
        !/^shape:col-\d+-shadow-/.test(s.id)) continue
    const page = s.props.pageIndex + 1
    rows.set(page, rows.has(page) ? null : s)
  }
  return rows
}

function displayedShape(editor: Editor, proof: PageProof, pages: Pages, rows: ReturnType<typeof historicalRows>) {
  if (!Number.isSafeInteger(proof.page) || proof.page < 1 || !/^[a-f0-9]{64}$/.test(proof.sha256)) {
    throw new Error('Invalid diff page identity')
  }
  if (proof.pane === 'current') {
    const row = pages[proof.page - 1]
    if (!row) throw new Error(`Unknown current page ${proof.page}`)
    const shape = editor.getShape(row.shapeId) as PageShape | undefined
    if (shape && shape.type !== 'svg-page') throw new Error(`Invalid current page ${proof.page}`)
    return shape
  }
  if (proof.pane !== 'historical') throw new Error('Unknown diff pane')
  const shape = rows.get(proof.page)
  if (shape === null) throw new Error(`Cannot verify ambiguous historical page ${proof.page}`)
  return shape
}

async function verifyBytes(proof: PageProof, bytes: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bytes)))
  const actual = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('')
  if (actual !== proof.sha256) throw new Error(`Displayed SVG differs from the compared render for ${proof.pane} page ${proof.page}`)
}

export async function verifyHistoryPage(
  editor: Editor, proof: PageProof, pages: Pages, version: string, rows = historicalRows(editor, version),
) {
  const shape = displayedShape(editor, proof, pages, rows)
  const bytes = shape && getSvgText(shape.id)
  if (!shape || !bytes) throw new Error(`Cannot verify displayed SVG for ${proof.pane} page ${proof.page}`)
  await verifyBytes(proof, bytes)
  const check = (current = historicalRows(editor, version)) => {
    if (displayedShape(editor, proof, pages, current)?.id !== shape.id || getSvgText(shape.id) !== bytes) {
      throw new Error(`Displayed SVG changed during comparison for ${proof.pane} page ${proof.page}`)
    }
  }
  return { shapeId: shape.id, bytes, check }
}

// The history column virtualizes its page shapes. Keep comparison records local
// until every rendered witness for that result is on screen or in its buffer.
// The ordinary page lifecycle supplies the bytes; Show diff never loads a page.
export function watchDiffPages(
  editor: Editor, pages: Pages, version: string, results: DiffPageResult[],
  checkOccurrence: () => void, show: (shapes: DiffShape[], pending: number[]) => void,
  fail: (error: unknown) => void,
) {
  const proofs = new Map<string, PageProof>()
  const key = (p: PageProof) => `${p.pane}:${p.page}`
  for (const result of results) {
    if (result.shapes.length && !result.proofs.length) throw new Error(`Missing display proof for page ${result.page}`)
    for (const p of result.proofs) {
      const prior = proofs.get(key(p))
      if (prior && prior.sha256 !== p.sha256) throw new Error(`Compared SVG changed for ${key(p)}`)
      proofs.set(key(p), p)
    }
  }
  let stopped = false
  let generation = 0
  const listeners = new Map<TLShapeId, () => void>()
  const verified = new Map<string, { id: TLShapeId; bytes: string }>()
  let unlisten: (() => void) | undefined
  function stop() {
    stopped = true
    unlisten?.()
    for (const unsubscribe of listeners.values()) unsubscribe()
    listeners.clear()
  }
  function displayVerified() {
    const pending: number[] = []
    const shapes: DiffShape[] = []
    for (const result of results) {
      if (result.proofs.every(p => verified.has(key(p)))) shapes.push(...result.shapes)
      else pending.push(result.page)
    }
    show(shapes, pending)
  }
  async function refresh() {
    if (stopped) return
    const run = ++generation
    try {
      checkOccurrence()
      const rows = historicalRows(editor, version)
      const watching = new Set<TLShapeId>()
      const checks: [string, PageProof][] = []
      for (const [k, proof] of proofs) {
        const shape = displayedShape(editor, proof, pages, rows)
        if (!shape) { verified.delete(k); continue }
        watching.add(shape.id)
        if (!listeners.has(shape.id)) listeners.set(shape.id, subscribeSvgText(shape.id, refresh))
        const bytes = getSvgText(shape.id)
        if (bytes === undefined) { verified.delete(k); continue }
        const known = verified.get(k)
        if (known?.id === shape.id) {
          if (known.bytes !== bytes) throw new Error(`Displayed SVG changed during comparison for ${proof.pane} page ${proof.page}`)
          continue
        }
        verified.delete(k)
        checks.push([k, proof])
      }
      for (const [id, unsubscribe] of listeners) {
        if (!watching.has(id)) { unsubscribe(); listeners.delete(id) }
      }
      displayVerified()
      if (!checks.length) return
      const newlyVerified = await Promise.all(checks.map(async ([k, proof]) =>
        [k, await verifyHistoryPage(editor, proof, pages, version, rows)] as const))
      if (stopped || generation !== run) return
      checkOccurrence()
      const now = historicalRows(editor, version)
      for (const [k, witness] of newlyVerified) {
        witness.check(now)
        verified.set(k, { id: witness.shapeId, bytes: witness.bytes })
      }
      displayVerified()
    } catch (error) {
      if (!stopped && generation === run) { stop(); fail(error) }
    }
  }
  if (proofs.size && editor.store) {
    unlisten = editor.store.listen(({ changes }) => {
      if (Object.values(changes.added).some(r => r.typeName === 'shape' && String(r.type) === 'svg-page') ||
          Object.values(changes.removed).some(r => r.typeName === 'shape' && String(r.type) === 'svg-page') ||
          Object.values(changes.updated).some(([,r]) => r.typeName === 'shape' && String(r.type) === 'svg-page')) void refresh()
    }, { scope: 'document' })
  }
  void refresh()
  return stop
}
