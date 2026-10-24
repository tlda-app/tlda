// Vite owns the app's KaTeX files. The stylesheet is read as text and each
// woff2 face as a data URI, so the pair can be carried without any request.
import css from 'katex/dist/katex.min.css?raw'

const fonts = import.meta.glob('/node_modules/katex/dist/fonts/*.woff2', {
  eager: true, query: '?inline', import: 'default',
}) as Record<string, string>

export const bundledKatex = { css, fonts: Object.fromEntries(Object.entries(fonts).map(([file, uri]) => [file.split('/').pop()!, uri])) }
