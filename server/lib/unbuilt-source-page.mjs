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

/**
 * A TeX document built in a project of another format: its pages, each the same live SVG the
 * page renderer serves for a LaTeX project's own targets. Click-to-source and
 * notes anchored to the TeX source need the per-document synctex a primary
 * LaTeX document has; until that exists the page says so, and offers neither
 * (no `data-source-line`, so the rendered-page Cmd-click finds nothing).
 */
export function renderBuiltTexHtml({ title, sourceFile, texBase, pages }) {
  const depth = String(sourceFile).split('/').length - 1
  const prefix = '../'.repeat(depth)
  const images = Array.from({ length: Number(pages) || 0 }, (_, index) =>
    `<img class="page" loading="lazy" alt="${escapeText(sourceFile)} page ${index + 1}" src="${prefix}${encodeURIComponent(texBase)}-page-${index + 1}.svg">`).join('\n')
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
    .page { display: block; width: 100%; height: auto; background: #fff; margin: 0 auto 24px; box-shadow: 0 1px 4px rgba(0,0,0,.25); }
  </style>
</head>
<body data-tlda-tex-document>
<div class="tlda-tex-notice" role="status">Click-to-source and notes anchored to the TeX source are not available for ${escapeText(sourceFile)} yet.</div>
${images}
</body>
</html>`
}
