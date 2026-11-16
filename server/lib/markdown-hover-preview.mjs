import { open } from 'node:fs/promises'
import { renderMarkdownColumnHtml } from './build-markdown.mjs'

export const MARKDOWN_HOVER_MAX_BYTES = 128 * 1024

export function renderMarkdownHover(source, file) {
  if (!/\.(md|markdown)$/i.test(file)) throw Object.assign(new Error('Markdown preview requires a Markdown file'), { status: 400 })
  if (Buffer.byteLength(source, 'utf8') > MARKDOWN_HOVER_MAX_BYTES) {
    throw Object.assign(new Error('This document is too large to preview. Click to open it.'), { status: 413 })
  }
  return renderMarkdownColumnHtml({ source, title: file.split('/').pop(), isTaskDoc: false })
}

export async function readMarkdownHover(file) {
  if (!/\.(md|markdown)$/i.test(file)) throw Object.assign(new Error('Markdown preview requires a Markdown file'), { status: 400 })
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(MARKDOWN_HOVER_MAX_BYTES + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (!chunk.bytesRead) break
      bytesRead += chunk.bytesRead
    }
    if (bytesRead > MARKDOWN_HOVER_MAX_BYTES) throw Object.assign(new Error('This document is too large to preview. Click to open it.'), { status: 413 })
    return renderMarkdownHover(buffer.subarray(0, bytesRead).toString('utf8'), file)
  } finally { await handle.close() }
}
