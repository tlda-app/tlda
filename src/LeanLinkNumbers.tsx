import { useEditor, useValue } from 'tldraw'
import { linkOf } from './leanLinks'

// Each end of a paper ⇄ Lean pair carries its pair's number, small, at its
// start: drawn on the canvas, so it moves and scales with the highlight. Its
// colour is the pair's: what the judgment is, or grey while lapsed.
const FILL: Record<string, string> = { match: '#65c365', 'not-quite': '#ffc940', mismatch: '#ff6b6b' }
const LAPSED = '#9fa1a4'

export function LeanLinkNumbers() {
  const editor = useEditor()
  const ends = useValue('lean link numbers', () => editor.getCurrentPageShapes().flatMap(shape => {
    const link = linkOf(shape)
    const bounds = link && editor.getShapePageBounds(shape.id)
    return link && bounds ? [{ id: shape.id, number: link.number, x: bounds.minX, y: bounds.minY, fill: link.lapsed ? LAPSED : FILL[link.judged] || LAPSED }] : []
  }), [editor])
  if (!ends.length) return null
  return <>
    {ends.map(end => <div key={end.id} aria-label={`Paper ⇄ Lean pair ${end.number}`} style={{
      position: 'absolute', left: end.x - 9, top: end.y - 9, width: 16, height: 16, borderRadius: 8,
      background: end.fill, color: '#1f2328', font: '600 10px/16px -apple-system, BlinkMacSystemFont, sans-serif',
      textAlign: 'center', pointerEvents: 'none', boxShadow: '0 0 0 1.5px #fff',
    }}>{end.number}</div>)}
  </>
}
