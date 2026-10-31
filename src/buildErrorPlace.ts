// Where a build error with no synctex table lives on screen.
//
// Skip, 2026-10-21 (chat#9648324): clicking an error's location should take
// him there ("clickable shit, like the fucking line ranges"; "You click off
// the fucking thing, and it doesn't do shit"). A TeX error is placed through
// synctex into the open ref docview. A .qmd or .md error has no synctex
// table, so that path found nothing and the click did nothing.
//
// This resolves such an error to the source-place card chat already opens
// for `/docs/<project>/<page>.html#L<line>`: the rendered page whose source
// is the error's file, opened at the line. Nothing here opens an editor.

import type { BuildError } from './useYjsSync'
import type { HtmlPageEntry } from './loaders/htmlLoader'

export type BuildErrorPlaceCard = { url: string; title: string; line: number; file: string }

const SYNCTEX_FILE = /\.(tex|bib|sty|cls|ltx)$/i

/** The page whose source is the error's file; knitr may name it by basename. */
export function pageForSourceFile(pages: HtmlPageEntry[], file: string): HtmlPageEntry | null {
  const wanted = file.replace(/^\.\//, '')
  return pages.find(page => page.source?.file === wanted)
    ?? pages.find(page => !!page.source?.file && page.source.file.split('/').pop() === wanted.split('/').pop())
    ?? null
}

export function buildErrorPlaceCard(
  error: Pick<BuildError, 'file' | 'line'> & { lineEnd?: number },
  pages: HtmlPageEntry[],
  basePath: string,
): BuildErrorPlaceCard | null {
  if (!error.file || error.line == null || SYNCTEX_FILE.test(error.file)) return null
  const page = pageForSourceFile(pages, error.file)
  if (!page?.source?.file) return null
  const range = error.lineEnd != null && error.lineEnd !== error.line ? `-${error.lineEnd}` : ''
  return {
    url: page.url || `${basePath}${page.file}`,
    title: `${page.source.file.split('/').pop()}:${error.line}${range}`,
    line: error.line,
    file: page.source.file,
  }
}
