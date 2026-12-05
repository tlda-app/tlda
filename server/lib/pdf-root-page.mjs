import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { extractPdfArtifacts } from './build-pdf.mjs'
import { coalesceInflight } from '../../shared/inflight-coalesce.mjs'

/**
 * A PDF root beside a project's own document is its own page: the PDF's pages,
 * extracted by the same `extractPdfArtifacts` a PDF project's build runs, when
 * the page is first viewed. The extraction is kept under the project's output,
 * named by the PDF's content hash, so a changed PDF is a new extraction and an
 * unchanged one is extracted once. A build that clears the output costs one
 * re-extraction on the next view.
 */
const ROOT = posix.join('_assets', 'pdf-roots')
const extracting = new Map()

export function pdfRootCacheDir(outputDir, hash) {
  return join(outputDir, ROOT, hash)
}

/** The extracted pages of `bytes` under `outputDir`, extracting them once. */
export async function pdfRootPages({ outputDir, pdfPath, bytes }) {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
  const dir = pdfRootCacheDir(outputDir, hash)
  const manifestFile = join(dir, 'pages.json')
  if (!existsSync(manifestFile)) {
    await coalesceInflight(extracting, dir, async () => {
      if (existsSync(manifestFile)) return
      // Extract beside the destination and rename into place, so a reader never
      // sees a half-written set of pages.
      const partial = `${dir}.partial-${process.pid}-${Date.now()}`
      mkdirSync(partial, { recursive: true })
      try {
        const manifest = await extractPdfArtifacts({ pdfPath, outDir: partial, target: 'page', project: {}, outputPdf: 'document.pdf' })
        const pages = manifest.pages.map(page => ({ file: page.file, width: page.width, height: page.height }))
        writeFileSync(join(partial, 'pages.json'), `${JSON.stringify({ pages })}\n`)
        rmSync(dir, { recursive: true, force: true })
        renameSync(partial, dir)
      } catch (error) {
        rmSync(partial, { recursive: true, force: true })
        throw error
      }
    })
  }
  const { pages } = JSON.parse(readFileSync(manifestFile, 'utf8'))
  return { hash, pages, prefix: posix.join(ROOT, hash) }
}

function escapeText(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/** The page for a PDF root served at `<sourceFile>.html`: its extracted pages. */
export function renderPdfRootHtml({ title, sourceFile, pages, prefix }) {
  // Page images resolve against the page's own address, one level per folder.
  const up = '../'.repeat(String(sourceFile).split('/').length - 1)
  const pageHtml = pages.map((page, index) =>
    `<div class="tlda-pdf-page" data-page="${index + 1}" style="aspect-ratio:${page.width} / ${page.height}">`
    + `<img class="page" loading="lazy" alt="${escapeText(sourceFile)} page ${index + 1}" src="${up}${prefix}/${encodeURIComponent(page.file)}"></div>`).join('\n')
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(title)}</title>
  <style>
    html, body { background: transparent; }
    body { margin: 0; padding: 32px 40px 80px; }
    .tlda-pdf-page { position: relative; margin: 0 auto 24px; }
    .page { display: block; width: 100%; height: 100%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.25); }
  </style>
</head>
<body data-tlda-pdf-document data-source-file="${escapeText(sourceFile)}">
${pageHtml}
</body>
</html>`
}
