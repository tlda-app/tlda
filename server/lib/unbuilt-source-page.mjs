function escapeText(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/**
 * A document root this project's build does not compile -- a TeX root in a
 * Quarto or deck project -- shown as its current source, so it is still one of
 * the project's documents on the canvas. The banner says why it is source and
 * not pages. Each line carries `id="L<n>"` and `data-source-line`, as the Lean
 * page does, so a line link and Cmd-click reach the source editor.
 */
export function renderUnbuiltSourceHtml({ source, title, sourceFile, builder }) {
  const lines = String(source).split(/\r?\n/)
  if (String(source).endsWith('\n') || !source) lines.pop()
  const body = lines.map((line, index) =>
    `<span class="line" id="L${index + 1}" data-source-line="${index + 1}">${escapeText(line)}</span>`).join('\n')
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(title)}</title>
  <style>
    html, body { background: transparent; }
    body { color: #222222; margin: 0; padding: 32px 40px 80px; }
    .tlda-unbuilt { font: 600 0.8rem/1.4 system-ui, sans-serif; color: #8a4b00; background: rgba(255, 176, 32, 0.18);
      border: 1px dashed rgba(138, 75, 0, 0.5); border-radius: 6px; padding: 8px 12px; margin-bottom: 20px; }
    pre { margin: 0; font: 0.8rem/1.55 'SF Mono', 'Fira Mono', monospace; white-space: pre; overflow-x: auto; }
    .line:target { background: rgba(255, 213, 79, 0.35); }
  </style>
</head>
<body data-tlda-unbuilt-source>
<div class="tlda-unbuilt" role="status">Unbuilt · ${escapeText(sourceFile)} is shown as its source: this project's ${escapeText(builder)} build does not compile TeX.</div>
<pre><code>${body}${String(source).endsWith('\n') ? '\n' : ''}</code></pre>
</body>
</html>`
}

// A dvisvgm page's viewBox is "-72 -72 612 792" (US Letter); synctex measures
// from the TeX origin, 72pt in from the top left, which is viewBox 0,0.
const PAGE_W = 612
const PAGE_H = 792
const TEX_ORIGIN = 72

/**
 * Each page's source bands, from the document's own `<texBase>-lookup.json`:
 * one band per source line set on the page, from halfway up to the line before
 * to halfway down to the line after, as a percentage of the page. A band is a
 * block carrying `data-source-line` (and `data-source-file` for an input file),
 * which is what the rendered-page Cmd-click and the notes anchored to source
 * already read on every HTML page.
 *
 * The lookup names files by basename (scripts/extract-synctex-lookup.mjs): its
 * own root is `meta.texFile`, an input file `name:line`. The root's band names
 * the root's project path; an input file is placed beside the root.
 */
export function texSourceBands(lookup, { sourceFile, pages }) {
  const dir = String(sourceFile).includes('/') ? String(sourceFile).slice(0, String(sourceFile).lastIndexOf('/') + 1) : ''
  const own = String(lookup?.meta?.texFile || '')
  const byPage = new Map()
  for (const [key, entry] of Object.entries(lookup?.lines || {})) {
    const page = Number(entry?.page)
    const y = Number(entry?.y)
    if (!Number.isInteger(page) || page < 1 || page > pages || !(y >= 0) || y > PAGE_H - TEX_ORIGIN) continue
    const colon = key.indexOf(':')
    const name = colon >= 0 ? key.slice(0, colon) : own
    const line = Number(colon >= 0 ? key.slice(colon + 1) : key)
    if (!Number.isInteger(line) || line < 1) continue
    const file = !name || name === own ? String(sourceFile) : `${dir}${name}`
    const rows = byPage.get(page) || []
    rows.push({ file, line, top: (y + TEX_ORIGIN) / PAGE_H })
    byPage.set(page, rows)
  }
  const bands = new Map()
  for (const [page, rows] of byPage) {
    // One band per baseline: the earliest source line set there.
    rows.sort((a, b) => a.top - b.top || a.line - b.line)
    const lines = rows.filter((row, i) => i === 0 || row.top - rows[i - 1].top > 1e-6)
    bands.set(page, lines.map((row, i) => {
      const start = i === 0 ? TEX_ORIGIN / PAGE_H : (lines[i - 1].top + row.top) / 2
      const end = i === lines.length - 1 ? row.top + 0.01 : (row.top + lines[i + 1].top) / 2
      return { ...row, start, end }
    }))
  }
  return bands
}

const percent = value => `${(value * 100).toFixed(3)}%`

/**
 * A TeX document built in a project of another format: its pages, each the
 * same live SVG the page renderer serves for a LaTeX project's own targets,
 * with the source bands of that document's own synctex lookup laid over them.
 * Without a lookup (an older build, or synctex that failed) the page says so.
 */
export function renderBuiltTexHtml({ title, sourceFile, texBase, pages, lookup = null }) {
  const depth = String(sourceFile).split('/').length - 1
  const prefix = '../'.repeat(depth)
  const count = Number(pages) || 0
  const bands = lookup ? texSourceBands(lookup, { sourceFile, pages: count }) : new Map()
  const pageHtml = Array.from({ length: count }, (_, index) => {
    const image = `<img class="page" loading="lazy" alt="${escapeText(sourceFile)} page ${index + 1}" src="${prefix}${encodeURIComponent(texBase)}-page-${index + 1}.svg">`
    const marks = (bands.get(index + 1) || []).map(band =>
      `<span class="tlda-tex-line" data-source-line="${band.line}"${band.file === String(sourceFile) ? '' : ` data-source-file="${escapeText(band.file)}"`} style="top:${percent(band.start)};height:${percent(Math.max(0.002, band.end - band.start))}"></span>`).join('')
    return `<div class="tlda-tex-page" data-page="${index + 1}">${image}${marks}</div>`
  }).join('\n')
  const notice = lookup ? '' : `<div class="tlda-tex-notice" role="status">Click-to-source and notes anchored to the TeX source are unavailable for ${escapeText(sourceFile)}: its build has no synctex lookup.</div>\n`
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(title)}</title>
  <style>
    html, body { background: transparent; }
    body { margin: 0; padding: 32px 40px 80px; }
    .tlda-tex-notice { font: 600 0.8rem/1.4 system-ui, sans-serif; color: #2f4b7c; background: rgba(90, 130, 200, 0.14);
      border: 1px dashed rgba(47, 75, 124, 0.45); border-radius: 6px; padding: 8px 12px; margin-bottom: 20px; }
    .tlda-tex-page { position: relative; margin: 0 auto 24px; }
    .page { display: block; width: 100%; height: auto; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.25); }
    .tlda-tex-line { position: absolute; left: 0; right: 0; display: block; }
  </style>
</head>
<body data-tlda-tex-document data-source-file="${escapeText(sourceFile)}">
${notice}${pageHtml}
</body>
</html>`
}
