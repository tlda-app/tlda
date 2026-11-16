import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { calibrateFromLattice, parseGuidePoints } from '../../shared/canvas-marks-calibration.mjs'

// A drawable figure (`::: {.canvas-marks ...}`) that the reader cannot
// calibrate attaches nothing: no dots, no table, only a console line in the
// reader's browser. The build that rendered it holds the declaration and the
// SVG, so it reports the same reason, through the shared calibration, as a
// warning on the document. Nothing is added to the page.

const DECLARATION = /<div\b[^>]*\bclass="[^"]*\bcanvas-marks\b[^"]*"[^>]*>/g
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`))
  return m ? m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&') : null
}

// svglite writes each guide as a plain `<circle cx=".." cy=".." r=".."/>`;
// that is the only shape this reads. A figure drawn some other way has no
// circles here, and the calibration says so.
function circlesOf(svg) {
  return [...svg.matchAll(/<circle\b[^>]*>/g)].map(([tag]) => {
    const num = name => Number((tag.match(new RegExp(`\\s${name}=['"]([^'"]+)['"]`)) || [])[1])
    return { cx: num('cx'), cy: num('cy') }
  }).filter(c => Number.isFinite(c.cx) && Number.isFinite(c.cy))
}

/** One message per declared figure in `htmlPath` that cannot calibrate. */
export function canvasMarksFigureWarnings(htmlPath) {
  const html = readFileSync(htmlPath, 'utf8')
  const warnings = []
  for (const match of html.matchAll(DECLARATION)) {
    const name = attr(match[0], 'data-ojs-name') || '(unnamed)'
    const where = `canvas-marks figure "${name}"`
    try {
      const guides = parseGuidePoints(attr(match[0], 'data-guides'))
      const img = html.slice(match.index).match(/<img\b[^>]*\s(?:data-)?src="([^"]+)"/)
      if (!img) throw new Error('no figure image inside the declaration')
      const svgPath = resolve(dirname(htmlPath), decodeURI(img[1].split(/[?#]/)[0]))
      if (!/\.svg$/i.test(svgPath)) throw new Error(`the figure is ${img[1]}, not an SVG`)
      if (!existsSync(svgPath)) throw new Error(`the figure ${img[1]} was not written by this render`)
      calibrateFromLattice(circlesOf(readFileSync(svgPath, 'utf8')), guides)
    } catch (error) {
      warnings.push(`${where}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return warnings
}
