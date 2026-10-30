/** The page sizing shared by the writing SVG renderer and recorded readers. */
export function scaleSvgPage(svg: SVGSVGElement | null): void {
  if (!svg) return
  svg.setAttribute('width', '100%')
  svg.setAttribute('height', '100%')
  svg.style.display = 'block'
}

/** A recording carries its SVG as an inert document, with the same sizing/fonts. */
export function recordedSvgPageHtml(text: string, ink: string): string {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml')
  const svg = parsed.documentElement
  if (svg.localName !== 'svg' || parsed.querySelector('parsererror')) throw new Error('The recorded page did not return an SVG document.')
  scaleSvgPage(svg as unknown as SVGSVGElement)
  // The existing snapshot sandbox is the execution boundary. These values
  // only style its document; the SVG's own font faces remain in that document.
  const color = ink.replace(/[<>{};]/g, '')
  return `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}svg{fill:${color}}</style></head><body>${svg.outerHTML}</body></html>`
}
