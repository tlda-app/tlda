import { DOMParser } from '@xmldom/xmldom'
import { create as openFont } from 'fontkit'

// This is the positioned-text subset emitted by dvisvgm. Other layouts need
// their own measured glyph positions; never estimate an advance from font size.
const attributes = {
  svg: ['xmlns', 'xmlns:xlink', 'version', 'width', 'height', 'viewBox'],
  g: ['id'], a: ['xlink:href', 'xlink:title'], style: ['type'],
  text: ['class', 'x', 'y'], tspan: ['x', 'y', 'fill'],
  rect: ['x', 'y', 'width', 'height'], metadata: ['id'],
}
const fail = message => { throw new Error(message) }
const tight = text => text.replace(/\s+/gu, '')
const unique = (haystack, needle) => needle.length && haystack.indexOf(needle) >= 0 &&
  haystack.indexOf(needle, haystack.indexOf(needle) + 1) === -1

export function positionedPage(svg) {
  if (/<!DOCTYPE|<\?xml-stylesheet/i.test(svg)) fail('unsupported SVG document declaration')
  const reject = () => fail('invalid SVG markup')
  const doc = new DOMParser({ errorHandler: { warning: reject, error: reject, fatalError: reject } }).parseFromString(svg, 'image/svg+xml')
  const root = doc.documentElement
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') fail('expected an SVG page')
  const vb = root.getAttribute('viewBox').trim().split(/\s+/).map(Number)
  // The existing TeX canvas transform is for a US Letter dvisvgm viewBox.
  if (vb.length !== 4 || vb[0] !== -72 || vb[1] !== -72 || vb[2] !== 612 ||
      !Number.isFinite(vb[3]) || Math.abs(vb[3] - 792) > 0.0001) fail('unsupported page viewBox')
  const elements = Array.from(doc.getElementsByTagName('*'))
  for (const el of elements) {
    const allowed = attributes[el.nodeName]
    if (el.namespaceURI !== root.namespaceURI || !Array.isArray(allowed) ||
        Array.from(el.attributes).some(a => !allowed.includes(a.name))) fail('unsupported SVG layout')
    if (el !== root && !['svg','g','a'].includes(el.parentNode.nodeName) &&
        !(el.nodeName === 'tspan' && el.parentNode.nodeName === 'text')) fail('unsupported SVG nesting')
    if (el.hasAttribute('fill') && !/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(el.getAttribute('fill'))) fail('unsupported text fill')
    if (el !== root && el.nodeName === 'svg') fail('nested SVG viewport')
  }
  const fonts = new Map(), styles = new Map()
  const stylesheets = elements.filter(el => el.nodeName === 'style')
  if (stylesheets.length !== 1) fail('missing or ambiguous page stylesheet')
  const rest = stylesheets[0].textContent
    .replace(/@font-face\s*\{font-family:([\w-]+);src:url\(data:application\/x-font-woff2;base64,([a-zA-Z0-9+/=]+)\) format\('woff2'\);\}/g, (_, family, bytes) => {
      if (fonts.has(family)) fail('ambiguous embedded font')
      fonts.set(family, bytes)
      return ''
    })
    .replace(/text\.([\w-]+)\s*\{font-family:([\w-]+);font-size:([\d.]+)px\}/g, (_, cls, family, size) => {
      if (styles.has(cls) || !(Number(size) > 0)) fail('ambiguous SVG text style')
      styles.set(cls, { family, size: Number(size) })
      return ''
    })
  if (rest.trim()) fail('unsupported SVG text styles')
  const glyphs = []
  for (const el of elements.filter(e => e.nodeName === 'text')) {
    const style = styles.get(el.getAttribute('class'))
    if (!style || !fonts.has(style.family)) fail('missing embedded font')
    let font = fonts.get(style.family)
    if (typeof font === 'string') {
      const bytes = Buffer.from(font, 'base64')
      if (bytes.toString('ascii', 0, 4) !== 'wOF2') fail('invalid embedded font')
      font = openFont(bytes)
      if (['kern','GPOS','GSUB','fvar','morx','mort','kerx','trak'].some(key => key in font.directory.tables)) fail('unsupported font shaping')
      fonts.set(style.family, font)
    }
    let x = NaN, y = NaN
    function position(node) {
      for (const key of ['x','y']) {
        if (!node.hasAttribute(key)) continue
        const coord = node.getAttribute(key)
        if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(coord) || !Number.isFinite(Number(coord))) fail('unsupported glyph coordinate')
        if (key === 'x') x = Number(coord)
        else y = Number(coord)
      }
    }
    position(el)
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === 8) continue
      let value
      if (node.nodeType === 3) {
        value = node.data
        if (!value.trim()) continue
      } else {
        if (node.nodeName !== 'tspan') fail('unsupported text run')
        position(node)
        value = node.textContent
      }
      for (const c of value) {
        if (/\s/u.test(c) || c.length !== 1 || !font.hasGlyphForCodePoint(c.codePointAt(0))) fail('unsupported glyph')
        const glyph = font.glyphForCodePoint(c.codePointAt(0))
        const scale = style.size / font.unitsPerEm
        const width = glyph.advanceWidth * scale
        if (!Number.isFinite(x+y+width) || !(width > 0)) fail('unmeasured glyph')
        glyphs.push({ c, x, y, end: x + width, glyph, scale, size: style.size, fill: node.nodeType === 1 && node.getAttribute('fill') })
        x += width
      }
    }
  }
  glyphs.sort((a,b) => a.y-b.y || a.x-b.x)
  const rules = elements.filter(el => el.nodeName === 'rect').map(el => {
    const values = ['x', 'y', 'width', 'height'].map(key => Number(el.getAttribute(key)))
    if (!values.every(Number.isFinite)) fail('unsupported SVG rule bounds')
    return values
  })
  return { glyphs, text: glyphs.map(g => g.c).join(''), rules }
}

// Compare a word break against measured whitespace in this font. Reject the
// gap between the two dvisvgm spacing populations used by injectWordSpaces.
function sameBreak(a, b, space) {
  if (a.y !== b.y) return space
  const gap = (b.x - a.end) / a.size
  // A gap of an em or more can separate columns. Ordinary prose spacing
  // cannot establish a continuous highlight across that layout.
  return space ? gap >= 0.23 && gap < 1 : gap <= 0.05 && b.x > a.x && b.end > a.end
}

export function renderedSpan(page, source, line, info, records) {
  const { colStart, colEnd } = info
  const value = line.slice(colStart, colEnd)
  const plain = /^[\p{L}\p{N} .,'’():;!?—–-]+$/u
  if (!value.trim() || !plain.test(value) || line.slice(0, colEnd).includes('%')) fail('changed text is not literal prose')
  const left = line.slice(0, colStart).match(/[\p{L}\p{N} .,'’():;!?—–-]*$/u)[0]
  const right = line.slice(colEnd).match(/^[\p{L}\p{N} .,'’():;!?—–-]*/u)[0]
  const before = left.match(/\S+\s*|\s+/g) || []
  const after = right.match(/\s*\S+|\s+/g) || []
  let prefix = '', suffix = ''
  const src = tight(source)
  for (;;) {
    prefix = (before.pop() || '') + prefix
    suffix += after.shift() || ''
    const context = (prefix+value+suffix).trim()
    const key = tight(context)
    if (!page.text.includes(key)) fail('no unique rendered occurrence in source context')
    if (unique(src,key) && unique(page.text,key)) {
      const first = page.text.indexOf(key)
      const chars = [...context.matchAll(/\S/gu)]
      const ok = chars.every((m,i) => i === 0 || sameBreak(page.glyphs[first+i-1],page.glyphs[first+i],
        m.index > chars[i-1].index + 1))
      // A unique substring of a longer printed word is not a word match.
      const previous = page.glyphs[first - 1]
      const next = page.glyphs[first + key.length]
      const edge = (a, b) => !a || !b || !/[\p{L}\p{N}]/u.test(a.c) || !/[\p{L}\p{N}]/u.test(b.c) || sameBreak(a, b, true)
      if (ok && edge(previous, page.glyphs[first]) && edge(page.glyphs[first + key.length - 1], next)) {
        const start = first + tight(prefix).length
        const hits = page.glyphs.slice(start,start+tight(value).length)
        const rows = new Map()
        for (const g of hits) {
          // SyncTeX points are TeX pt. dvisvgm serializes baselines in bp
          // to six decimal places; one TeX scaled point covers rounding.
          if (!records.some(r => Math.abs(r.y*72/72.27-g.y) <= 1/65536)) fail('rendered baseline does not match this source line')
          const ink = g.glyph.bbox
          if (!(ink.maxX > ink.minX && ink.maxY > ink.minY) || /^#(?:fff|ffffff)$/i.test(g.fill)) fail('changed glyph has no visible ink')
          if (page.rules.some(([x, y, w, h]) => x < g.x + ink.maxX * g.scale && x + w > g.x + ink.minX * g.scale &&
            y < g.y - ink.minY * g.scale && y + h > g.y - ink.maxY * g.scale)) fail('graphic intersects changed glyph')
          const span = rows.get(g.y)
          if (span) span.xEnd = g.end
          else rows.set(g.y,{ y:g.y, xStart:g.x, xEnd:g.end })
        }
        return [...rows.values()]
      }
    }
    if (!before.length && !after.length) fail('no unique rendered occurrence in source context')
  }
}

// Only the caller's own source input can nominate a page. The title argument
// is typeset at the actual maketitle invocation, not at its declaration.
export function changedLineRecords(map, inputId, lines, info) {
  if (!map || inputId == null) fail('no exact SyncTeX input')
  let line = info.lineNum
  let records = map.records.filter(r => r.inputId === inputId && r.line === line)
  if (!records.length && /^\s*\\title\{/.test(lines[line-1]) &&
      lines.filter(s => /^\s*\\title\{/.test(s)).length === 1) {
    const calls = lines.flatMap((s,i) => /^\s*\\maketitle(?![A-Za-z])/.test(s) ? [i+1] : [])
    if (calls.length === 1) records = map.records.filter(r => r.inputId === inputId && r.line === calls[0])
  }
  if (!records.length) fail('no SyncTeX position for changed text')
  return records
}
