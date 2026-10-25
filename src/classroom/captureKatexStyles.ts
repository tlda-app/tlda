import { bundledKatex } from './bundledKatexCss'

/** The stylesheet Quarto links for `html-math-method: katex` when the course names no directory. */
export const QUARTO_DEFAULT_KATEX_CSS = 'https://cdn.jsdelivr.net/npm/katex@latest/dist/katex.min.css'

/**
 * The app's own KaTeX stylesheet with every face inline. Each `src:` list keeps
 * only its woff2 entry as a data URI; a face the app does not bundle fails the
 * capture rather than leaving a request behind.
 */
export function katexStyles(css = bundledKatex.css, fonts: Record<string, string> = bundledKatex.fonts) {
  const inline = css.replace(/src:([^;}]*)/g, (_all, list: string) => {
    const file = list.match(/url\(\s*['"]?(?:\.\/)?fonts\/([^'")]+\.woff2)['"]?\s*\)\s*format\(['"]woff2['"]\)/)?.[1]
    const uri = file && fonts[file]
    if (!uri) throw new Error(`The app's KaTeX stylesheet has a font face with no bundled woff2 file (${file ?? list.trim().slice(0, 60)}).`)
    return `src:url(${uri}) format("woff2")`
  })
  if (/url\(\s*['"]?(?!data:)/.test(inline)) throw new Error("The app's KaTeX stylesheet still references an outside file.")
  return inline
}
