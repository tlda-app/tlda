import type { Editor, TLShapeId } from 'tldraw'
import { getSvgText } from './stores/svgTextStore'

export interface PageProof {
  pane: 'historical' | 'current'
  page: number
  sha256: string
}

interface DiffPageShape {
  id: TLShapeId
  type: string
  props: { compareRef?: string; pageIndex?: number }
}

// A hash-qualified history URL and the unversioned current output can contain
// different glyph positions for the same accepted source. Check the bytes
// held by the actual page shape before publishing highlights onto it.
export async function verifyHistoryPage(
  editor: Editor, proof: PageProof, pages: readonly { shapeId: TLShapeId }[], version: string,
) {
  if (!Number.isSafeInteger(proof.page) || proof.page < 1 || !/^[a-f0-9]{64}$/.test(proof.sha256)) {
    throw new Error('Invalid diff page identity')
  }
  const findShape = () => {
    if (proof.pane === 'current') {
      const id = pages[proof.page - 1]?.shapeId
      return id ? editor.getShape(id) as DiffPageShape | undefined : undefined
    }
    if (proof.pane !== 'historical') return undefined
    const samePage = (editor.getCurrentPageShapes() as DiffPageShape[]).filter(s => {
      if (s.type !== 'svg-page') return false
      const props = s.props
      return props.compareRef === version && props.pageIndex === proof.page - 1 &&
        /^shape:col-\d+-shadow-/.test(s.id)
    })
    return samePage.length === 1 ? samePage[0] : undefined
  }
  const shape = findShape()
  const bytes = shape?.type === 'svg-page' ? getSvgText(shape.id) : undefined
  const label = `${proof.pane} page ${proof.page}`
  if (!shape || !bytes) throw new Error(`Cannot verify displayed SVG for ${label}`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bytes)))
  const actual = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('')
  if (actual !== proof.sha256) throw new Error(`Displayed SVG differs from the compared render for ${label}`)
  const check = () => {
    if (findShape()?.id !== shape.id || getSvgText(shape.id) !== bytes) {
      throw new Error(`Displayed SVG changed during comparison for ${label}`)
    }
  }
  return { shapeId: shape.id, check }
}
