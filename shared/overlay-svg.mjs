// The SVG that may be laid over slides in a capture: exactly what
// mcp-server/lib/deck-annotation-overlay.mjs emits for canvas marks, and
// nothing else. The overlay travels from an agent's request into a person's
// browser, so anything outside this list -- script, foreignObject, event
// handlers, external urls -- is refused by the server and dropped by the
// deck bridge, which inlines these same lists.

export const OVERLAY_SVG_ELEMENTS = ['defs', 'marker', 'g', 'path', 'rect', 'ellipse', 'text', 'tspan']

export const OVERLAY_SVG_ATTRIBUTES = [
  'id', 'class', 'transform', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'opacity',
  'd', 'marker-end', 'x', 'y', 'dy', 'width', 'height', 'rx', 'ry', 'cx', 'cy',
  'viewBox', 'refX', 'refY', 'markerWidth', 'markerHeight', 'orient', 'font-family', 'font-size',
  'data-mark', 'data-kind', 'data-gesture', 'data-color', 'data-written',
]

/** An attribute value that could reach outside the overlay or run code. */
export function unsafeOverlayValue(value) {
  const v = String(value)
  if (/javascript:|data:|&#/i.test(v)) return true
  const urls = v.match(/url\(/gi) || []
  return urls.length > 0 && v.replace(/url\(#tlda-overlay-arrow\)/g, '').match(/url\(/i) !== null
}

/**
 * Null when svg is only allowlisted elements and attributes with plain text
 * between them; otherwise what was refused. Strict by construction: anything
 * this tokenizer does not recognise (comments, CDATA, processing
 * instructions, unquoted attributes) is refused rather than interpreted.
 */
export function overlaySvgProblem(svg) {
  const s = String(svg)
  const elements = new Set(OVERLAY_SVG_ELEMENTS)
  const attributes = new Set(OVERLAY_SVG_ATTRIBUTES)
  const tag = /<(\/?)([A-Za-z][\w-]*)((?:\s+[A-Za-z][\w:.-]*="[^"<>]*")*)\s*(\/?)>/y
  let at = 0
  while (at < s.length) {
    const lt = s.indexOf('<', at)
    if (lt < 0) break
    tag.lastIndex = lt
    const m = tag.exec(s)
    if (!m) return `unrecognised markup at offset ${lt}: ${JSON.stringify(s.slice(lt, lt + 40))}`
    if (!elements.has(m[2])) return `element <${m[2]}> is not allowed`
    for (const a of m[3].matchAll(/\s+([A-Za-z][\w:.-]*)="([^"<>]*)"/g)) {
      if (!attributes.has(a[1])) return `attribute ${a[1]} on <${m[2]}> is not allowed`
      if (unsafeOverlayValue(a[2])) return `attribute ${a[1]} on <${m[2]}> has an unsafe value`
    }
    at = tag.lastIndex
  }
  return null
}
