import { readFile } from 'node:fs/promises'
import { renderMarkdownColumnHtml } from './build-markdown.mjs'

export function renderMarkdownHover(source, file) {
  if (!/\.(md|markdown)$/i.test(file)) throw Object.assign(new Error('Markdown preview requires a Markdown file'), { status: 400 })
  return renderMarkdownColumnHtml({ source, title: file.split('/').pop(), isTaskDoc: false })
}

export async function readMarkdownHover(file) {
  if (!/\.(md|markdown)$/i.test(file)) throw Object.assign(new Error('Markdown preview requires a Markdown file'), { status: 400 })
  return renderMarkdownHover(await readFile(file, 'utf8'), file)
}
