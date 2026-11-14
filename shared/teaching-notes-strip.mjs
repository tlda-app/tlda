import { parse } from 'parse5'

// Teaching notes in a rendered page: a deck's presenter notes
// (`<aside class="notes">`) and any `.discussion` block. They stay in the
// authoring page, where the presenter view and the editor read them, and are
// cut out of what is posted to students. Cut by the parser's own source
// offsets, outermost element only, so every other byte of the page is kept.

const classes = node => new Set(String(node.attrs?.find(attr => attr.name === 'class')?.value || '').split(/\s+/).filter(Boolean))

function isTeachingNote(node) {
  if (!node.tagName) return false
  const names = classes(node)
  return names.has('discussion') || (node.tagName === 'aside' && names.has('notes'))
}

export function stripTeachingNotes(html) {
  const text = String(html)
  const spans = []
  const visit = node => {
    if (isTeachingNote(node) && node.sourceCodeLocation) {
      spans.push([node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset])
      return
    }
    for (const child of node.childNodes || []) visit(child)
    if (node.content) visit(node.content)
  }
  visit(parse(text, { sourceCodeLocationInfo: true }))
  if (!spans.length) return { html: text, removed: 0 }
  let out = ''
  let at = 0
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    out += text.slice(at, start)
    at = end
  }
  return { html: out + text.slice(at), removed: spans.length }
}
