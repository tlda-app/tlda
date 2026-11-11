// Marks drawn on a deck, as SVG in each slide's own coordinates.
//
// A deck sits on the canvas as one page shape holding the presentation strip:
// slides side by side, each `width` authored px wide, a stride of
// deckColumnStride(width) apart (shared/deck-strip.mjs, horizontal mode).
// A mark is a canvas shape over that strip. Subtracting its slide's origin
// gives the mark in the slide's authored px, which is the coordinate space of
// the slide's <section> in the captured deck, so the capture can draw it there.
//
// The slide a mark belongs to is the one stamped on it when it was drawn
// (meta.deckSlide, src/anchorCluster.ts), whose `n` is also its position in
// the strip at that time. Its `id` names the slide in whatever build is being
// captured, so a mark follows its slide when slides are inserted later. A mark
// with no stamp is placed by where it sits on the strip.

import { b64Vecs } from '@tldraw/tlschema'
import { deckColumnStride } from '../../shared/deck-strip.mjs'

// tldraw's default light theme (editor ThemeManager/defaultThemes).
const SOLID = {
  black: '#1d1d1d', blue: '#4465e9', green: '#099268', grey: '#9fa8b2',
  'light-blue': '#4ba1f1', 'light-green': '#4cb05e', 'light-red': '#f87777',
  'light-violet': '#e085f4', orange: '#e16919', red: '#e03131', violet: '#ae3ec9',
  yellow: '#f1ac4b', white: '#FFFFFF',
}
const HIGHLIGHT = {
  black: '#fddd00', blue: '#10acff', green: '#00ffc8', grey: '#cbe7f1',
  'light-blue': '#00f4ff', 'light-green': '#65f641', 'light-red': '#ff7fa3',
  'light-violet': '#ff88ff', orange: '#ffa500', red: '#ff636e', violet: '#c77cff',
  yellow: '#fddd00', white: '#ffffff',
}
// Drawn widths in authored px. tldraw's freehand outline varies with pressure;
// these are its typical widths, which is what a reader needs to see the mark.
const PEN_WIDTH = { s: 3.5, m: 5, l: 7, xl: 12 }
const HIGHLIGHT_WIDTH = { s: 12, m: 18, l: 24, xl: 32 }
const LINE_WIDTH = { s: 2, m: 3.5, l: 5, xl: 10 }

/** The kinds `view` accepts in `annotations`, and the canvas types each covers. */
export const ANNOTATION_KINDS = {
  pen: ['draw'],
  highlight: ['highlight'],
  arrow: ['arrow'],
  geo: ['geo'],
  text: ['text'],
  line: ['line'],
  note: ['math-note'],
}

/** `annotations: true` or a list of kinds → the canvas shape types to draw. */
export function annotationShapeTypes(annotations) {
  if (annotations === true) return new Set(Object.values(ANNOTATION_KINDS).flat())
  if (!Array.isArray(annotations) || !annotations.length) {
    throw new Error(`annotations must be true or a list of kinds (${Object.keys(ANNOTATION_KINDS).join(', ')}); got ${JSON.stringify(annotations)}`)
  }
  const unknown = annotations.filter(kind => !ANNOTATION_KINDS[kind])
  if (unknown.length) throw new Error(`unknown annotation kind ${unknown.map(k => JSON.stringify(k)).join(', ')}; the kinds are ${Object.keys(ANNOTATION_KINDS).join(', ')}`)
  return new Set(annotations.flatMap(kind => ANNOTATION_KINDS[kind]))
}

/** The presentation strip's page shape: the deck page that is not the writing view. */
export function findDeckStripPage(records, deckFile) {
  const pages = records.filter(r => r?.typeName === 'shape' && r.type === 'html-page'
    && typeof r.props?.url === 'string' && r.props.url.includes('_tldaDeck=1')
    && !r.props.url.includes('_tldaWriting=1')
    && (!deckFile || new URL(r.props.url, 'http://x').pathname.endsWith(`/${deckFile}`)))
  return pages.length === 1 ? pages[0] : null
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const num = n => Math.round(n * 100) / 100

function shapeTransform(shape, ox, oy) {
  const x = num(shape.x - ox)
  const y = num(shape.y - oy)
  const deg = num(((shape.rotation || 0) * 180) / Math.PI)
  return deg ? `translate(${x} ${y}) rotate(${deg})` : `translate(${x} ${y})`
}

function segmentPoints(seg) {
  if (Array.isArray(seg?.points)) return seg.points
  // An empty or one-point path is shorter than the encoding's first point.
  if (typeof seg?.path !== 'string' || seg.path.length < 16) return []
  return b64Vecs.decodePoints(seg.path)
}

/**
 * What a mark does, from its geometry: the words a reader would use for it.
 * Whether a horizontal line underlines or strikes through is decided in the
 * capture, where the text it sits on is laid out.
 */
export function markGesture(shape) {
  const p = shape.props || {}
  if (shape.type === 'highlight') return 'highlights'
  if (shape.type === 'geo') return p.geo === 'ellipse' || p.geo === 'oval' ? 'encircles' : 'boxes'
  if (shape.type === 'arrow') return 'arrow'
  if (shape.type === 'line') return 'line'
  if (shape.type === 'text' || shape.type === 'math-note') return 'writes'
  const pts = (p.segments || []).flatMap(segmentPoints)
  if (pts.length < 2) return 'dot'
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, length = 0
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i]
    minX = Math.min(minX, pt.x); minY = Math.min(minY, pt.y); maxX = Math.max(maxX, pt.x); maxY = Math.max(maxY, pt.y)
    if (i) length += Math.hypot(pt.x - pts[i - 1].x, pt.y - pts[i - 1].y)
  }
  const extent = Math.max(maxX - minX, maxY - minY)
  if (extent < 15) return 'dot'
  const first = pts[0]
  const last = pts[pts.length - 1]
  const chord = Math.hypot(last.x - first.x, last.y - first.y)
  if (chord / extent < 0.3 && length > 1.6 * extent) return 'encircles'
  let deviation = 0
  for (const pt of pts) {
    deviation = Math.max(deviation, Math.abs((last.x - first.x) * (first.y - pt.y) - (first.x - pt.x) * (last.y - first.y)) / Math.max(chord, 1))
  }
  if (deviation / Math.max(chord, 1) < 0.15) {
    const angle = Math.abs((Math.atan2(last.y - first.y, last.x - first.x) * 180) / Math.PI) % 180
    if (angle < 20 || angle > 160) return 'horizontal line'
    if (angle > 70 && angle < 110) return 'vertical line'
    return 'diagonal line'
  }
  return 'freehand'
}

function svgForShape(shape, ox, oy) {
  const p = shape.props || {}
  const color = p.color || 'black'
  const opacity = shape.opacity ?? 1
  const t = shapeTransform(shape, ox, oy)
  if (shape.type === 'draw' || shape.type === 'highlight') {
    const highlight = shape.type === 'highlight'
    const width = (highlight ? HIGHLIGHT_WIDTH : PEN_WIDTH)[p.size] ?? (highlight ? 18 : 5)
    const scale = p.scale || 1
    const paths = (p.segments || []).map(seg => {
      const pts = segmentPoints(seg)
      if (!pts.length) return ''
      const d = pts.map((pt, i) => `${i ? 'L' : 'M'}${num(pt.x * (p.scaleX ?? 1))} ${num(pt.y * (p.scaleY ?? 1))}`).join(' ')
      return `<path d="${pts.length === 1 ? `${d} l0.01 0` : d}"/>`
    }).join('')
    const stroke = highlight ? (HIGHLIGHT[color] || HIGHLIGHT.yellow) : (SOLID[color] || SOLID.black)
    return `<g transform="${t} scale(${scale})" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" opacity="${highlight ? Math.min(opacity, 0.55) : opacity}">${paths}</g>`
  }
  const stroke = SOLID[color] || SOLID.black
  const width = LINE_WIDTH[p.size] ?? 3.5
  if (shape.type === 'geo') {
    const w = num(p.w || 0)
    const h = num(p.h || 0)
    const body = p.geo === 'ellipse' || p.geo === 'oval'
      ? `<ellipse cx="${num(w / 2)}" cy="${num(h / 2)}" rx="${num(w / 2)}" ry="${num(h / 2)}"/>`
      : `<rect width="${w}" height="${h}" rx="${p.geo === 'rectangle' ? 0 : 8}"/>`
    return `<g transform="${t}" fill="none" stroke="${stroke}" stroke-width="${width}" opacity="${opacity}">${body}</g>`
  }
  if (shape.type === 'arrow' || shape.type === 'line') {
    let pts
    if (shape.type === 'arrow') {
      pts = [p.start, p.end].filter(Boolean)
    } else {
      pts = Object.values(p.points || {}).sort((a, b) => String(a.index).localeCompare(String(b.index)))
    }
    if (pts.length < 2) return ''
    const d = pts.map((pt, i) => `${i ? 'L' : 'M'}${num(pt.x)} ${num(pt.y)}`).join(' ')
    const marker = shape.type === 'arrow' ? ' marker-end="url(#tlda-overlay-arrow)"' : ''
    return `<g transform="${t}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" opacity="${opacity}"><path d="${d}"${marker}/></g>`
  }
  const text = typeof p.text === 'string' ? p.text : ''
  if ((shape.type === 'text' || shape.type === 'math-note') && text.trim()) {
    const lines = text.split('\n').map((line, i) => `<tspan x="0" dy="${i ? '1.3em' : '1em'}">${esc(line)}</tspan>`).join('')
    return `<g transform="${t}" opacity="${opacity}"><text fill="${stroke}" font-family="sans-serif" font-size="24">${lines}</text></g>`
  }
  return ''
}

/**
 * Per-slide SVG for the marks over a deck strip.
 *
 * @param {object[]} records  the project's canvas records
 * @param {object} options
 * @param {object} options.page        the strip's page shape (findDeckStripPage)
 * @param {number} options.width       authored slide width (the deck's Reveal width)
 * @param {Set<string>} options.types  canvas shape types to draw
 * @param {{index:number,id?:string}[]} options.slides  the captured build's slides, 0-based
 * @returns {Map<number, {svg:string, count:number, kinds:Record<string,number>}>}
 *   keyed by the captured build's 0-based slide index
 */
export function deckAnnotationOverlays(records, { page, width, types, slides }) {
  const stride = deckColumnStride(width)
  // The page shape is the strip scaled to the canvas; its width is the strip's.
  const stripSlides = Math.round((page.props.w / (page.props.scale ?? 1) - width) / stride) + 1
  const scale = page.props.w / ((stripSlides - 1) * stride + width)
  const byId = new Map(slides.filter(s => s.id).map(s => [s.id, s.index]))
  const out = new Map()
  for (const shape of records) {
    if (shape?.typeName !== 'shape' || !types.has(shape.type)) continue
    if (shape.parentId && shape.parentId !== page.parentId) continue
    const stamp = shape.meta?.deckSlide
    const stripX = (shape.x - page.x) / scale
    // The slide it was drawn on, by position on the strip when it was drawn.
    const drawnIndex = Number.isInteger(stamp?.n) ? stamp.n - 1 : Math.floor(stripX / stride)
    if (!(drawnIndex >= 0)) continue
    // The slide it belongs to in the captured build: by id, else by position.
    const capturedIndex = stamp?.id && byId.has(stamp.id) ? byId.get(stamp.id) : drawnIndex
    if (!slides.some(s => s.index === capturedIndex)) continue
    const originX = page.x + drawnIndex * stride * scale
    let svg = svgForShape(shape, originX, page.y)
    if (!svg) continue
    if (scale !== 1) svg = `<g transform="scale(${1 / scale})">${svg}</g>`
    const entry = out.get(capturedIndex) || { svg: '', count: 0, kinds: {} }
    const kind = Object.keys(ANNOTATION_KINDS).find(k => ANNOTATION_KINDS[k].includes(shape.type))
    const color = shape.props?.color || 'black'
    const written = (shape.type === 'text' || shape.type === 'math-note') ? String(shape.props?.text || '').trim().slice(0, 120) : ''
    // The capture reads these back to say what each mark touches.
    entry.svg += `<g class="tlda-mark" data-mark="${esc(shape.id)}" data-kind="${kind}" data-gesture="${markGesture(shape)}" data-color="${esc(color)}"${written ? ` data-written="${esc(written)}"` : ''}>${svg}</g>`
    entry.count += 1
    entry.kinds[kind] = (entry.kinds[kind] || 0) + 1
    out.set(capturedIndex, entry)
  }
  return out
}

/** The SVG defs every overlay shares. */
export const OVERLAY_DEFS = '<defs><marker id="tlda-overlay-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="context-stroke"/></marker></defs>'
