import { createDocumentManifest } from './document-manifest.mjs'

/** Describe the publication's ordered pages using the ordinary HTML contract. */
export function createCourseDocumentManifest(pages, pageBase) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('Course publication has no ordered pages in its page metadata')
  }
  return createDocumentManifest(
    { sourceFormat: 'qmd', renderer: 'quarto', documentFormat: 'html' },
    pages.map(page => ({ ...page, file: `${pageBase}${page.file}` })),
    {
      sourceMapping: 'none',
      view: {
        kind: 'html-pages',
        capabilities: { presentation: false, sourceMapping: false, searchableText: true },
      },
    },
  )
}
