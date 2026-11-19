import { parse } from 'parse5'

// Student-output strip and pre-publish gate for rendered HTML pages:
// - presenter notes (`::: {.notes}` -> `<aside class="notes">` / `<div class="notes">`)
//   and `.discussion` blocks are removed outright;
// - `.agent-new` review spans are unwrapped (inner HTML preserved; multi-class or
//   attributed elements drop only the `agent-new` class token);
// - non-marker HTML comments (`<!-- ... -->`) are removed while preserving
//   `<!--tlda-...-->` and `<!--/tlda-...-->` structural markers.
// Cut by the parser's own source offsets so every unrelated byte is preserved.

const TLDA_STRUCTURAL_COMMENT = /^\/?tlda-[A-Za-z0-9_-]+$/

const classes = node => new Set(String(node.attrs?.find(attr => attr.name === 'class')?.value || '').split(/\s+/).filter(Boolean))

export function isTldaStructuralComment(data) {
  return TLDA_STRUCTURAL_COMMENT.test(String(data))
}

function isTeachingNote(node) {
  if (!node.tagName) return false
  const names = classes(node)
  return names.has('discussion') || ((node.tagName === 'aside' || node.tagName === 'div') && names.has('notes'))
}

function isHiddenSection(node) {
  return Boolean(node.attrs?.some(attr =>
    attr.name === 'hidden'
    || ((attr.name === 'data-visibility' || attr.name === 'visibility') && String(attr.value).toLowerCase() === 'hidden')))
}

export function stripTeachingNotes(html) {
  const text = String(html)
  const edits = []
  let removed = 0
  const visit = node => {
    if (node.nodeName === '#comment') {
      if (!isTldaStructuralComment(node.data) && node.sourceCodeLocation) {
        edits.push([node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset, ''])
        removed += 1
      }
      return
    }
    if (isTeachingNote(node) && node.sourceCodeLocation) {
      edits.push([node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset, ''])
      removed += 1
      return
    }
    if (node.tagName) {
      const names = classes(node)
      if (names.has('agent-new') && node.sourceCodeLocation?.startTag) {
        const kept = [...names].filter(name => name !== 'agent-new')
        const otherAttrs = (node.attrs || []).filter(attr => attr.name !== 'class')
        const { startTag, endTag, attrs } = node.sourceCodeLocation
        if (node.tagName === 'span' && kept.length === 0 && otherAttrs.length === 0 && endTag) {
          edits.push([startTag.startOffset, startTag.endOffset, ''])
          edits.push([endTag.startOffset, endTag.endOffset, ''])
          removed += 1
        } else if (attrs?.class) {
          if (kept.length > 0) {
            const rawAttr = text.slice(attrs.class.startOffset, attrs.class.endOffset)
            const quote = rawAttr.includes("'") && !rawAttr.includes('"') ? "'" : '"'
            edits.push([attrs.class.startOffset, attrs.class.endOffset, `class=${quote}${kept.join(' ')}${quote}`])
          } else {
            let from = attrs.class.startOffset
            if (from > startTag.startOffset && /\s/.test(text[from - 1])) from -= 1
            edits.push([from, attrs.class.endOffset, ''])
          }
          removed += 1
        }
      }
    }
    for (const child of node.childNodes || []) visit(child)
    if (node.content) visit(node.content)
  }
  visit(parse(text, { sourceCodeLocationInfo: true }))
  if (!edits.length) return { html: text, removed: 0 }
  let out = ''
  let at = 0
  for (const [start, end, replacement] of edits.sort((a, b) => a[0] - b[0])) {
    out += text.slice(at, start) + replacement
    at = end
  }
  return { html: out + text.slice(at), removed }
}

export function assertNoTeachingNotes(html, label = 'Published page') {
  const text = String(html)
  const visit = (node, hiddenSectionAncestor = false, libraryStackAncestor = false) => {
    if (node.nodeName === '#comment') {
      if (!isTldaStructuralComment(node.data)) {
        const preview = String(node.data).trim().replace(/\s+/g, ' ').slice(0, 80)
        throw new Error(`${label}: the student page carries an unstripped HTML comment (${JSON.stringify(preview)}); refusing publication`)
      }
      return
    }
    let nextHidden = hiddenSectionAncestor
    let nextLibraryStack = libraryStackAncestor
    if (node.tagName) {
      const names = classes(node)
      if (names.has('discussion')) {
        throw new Error(`${label}: the student page carries a .discussion block; refusing publication`)
      }
      if ((node.tagName === 'aside' || node.tagName === 'div') && names.has('notes')) {
        throw new Error(`${label}: the student page carries presenter notes; refusing publication`)
      }
      if (names.has('agent-new')) {
        throw new Error(`${label}: the student page carries an unstripped .agent-new span; refusing publication`)
      }
      if (node.tagName === 'section') {
        const selfHidden = hiddenSectionAncestor || isHiddenSection(node)
        nextHidden = selfHidden
        const isLibrary = names.has('library') || (libraryStackAncestor && names.has('slide'))
        if (isLibrary && !selfHidden) {
          const id = node.attrs?.find(attr => attr.name === 'id')?.value
          throw new Error(`${label}: the student page carries an unhidden .library slide section${id ? ` (#${id})` : ''}; refusing publication`)
        }
        const hasLibraryLevel1Child = (node.childNodes || []).some(child =>
          child.tagName === 'section' && classes(child).has('level1') && classes(child).has('library'))
        if (hasLibraryLevel1Child) nextLibraryStack = true
      }
    }
    for (const child of node.childNodes || []) visit(child, nextHidden, nextLibraryStack)
    if (node.content) visit(node.content, nextHidden, nextLibraryStack)
  }
  visit(parse(text, { sourceCodeLocationInfo: true }))
}
