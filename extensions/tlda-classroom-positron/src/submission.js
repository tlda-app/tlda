'use strict'
// The same two faults the upload refuses, checked before the student zips.
//
// Deliberately a copy of the rules in server/lib/classroom-submission.mjs rather
// than an import: this runs in Positron's extension host on a student's laptop,
// with no server and no network. The wording is kept identical on purpose — a
// student who sees one message here and a different one at hand-in would think
// they were two different problems.

const PLACEHOLDER = /^\s*\*?\(?your answer here\)?\*?\s*$/i
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?([^)>\s]+)>?[^)]*\)/g
const REMOTE = /^(https?:|data:|mailto:|#)/i
const EMBED = /<embed\b[^>]*?\bsrc\s*=\s*(["'])([^"']+)\1[^>]*>/gi
const PDF = /\.pdf$/i

/**
 * The document with code removed, for asking what it *refers to*.
 *
 * An image written inside backticks is being shown to the reader, not included:
 * the week 0 handout tells students to write `![](my-photo.png)`, and reading
 * that as a real reference refuses the hand-in over a photo nobody ever had.
 */
function withoutCode(source) {
  return source
    .replace(/^[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, '')
    .replace(/`[^`\n]*`/g, '')
}

function decoded(target) {
  try { return decodeURIComponent(target.trim()) } catch { return target.trim() }
}

/** Images the document references, ignoring anything remote. PDFs are reported by `pdfWarnings`. */
function referencedImages(source) {
  const out = []
  for (const match of withoutCode(source).matchAll(MARKDOWN_IMAGE)) {
    const target = decoded(match[1])
    if (!REMOTE.test(target) && !PDF.test(target)) out.push(target)
  }
  return [...new Set(out)]
}

/** PDFs the text references, as `<embed src>` or as a markdown image. */
function referencedPdfs(source) {
  const text = withoutCode(source)
  const targets = [...text.matchAll(EMBED)].map(match => decoded(match[2]))
    .concat([...text.matchAll(MARKDOWN_IMAGE)].map(match => decoded(match[1])))
  return [...new Set(targets.filter(target => PDF.test(target) && !REMOTE.test(target)))]
}

/**
 * A reference that leaves the homework folder. The archive is that folder, so a
 * file reached through `../` or an absolute path is on this laptop and nowhere
 * else, although it renders perfectly here. Dropping a photo in visual mode is
 * one way to get such a reference: the Quarto editor writes the path to where
 * the file already is instead of copying it.
 */
function outsideFolder(target) {
  const normalized = target.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return true
  const parts = []
  for (const part of normalized.split('/')) {
    if (part === '..') { if (!parts.length) return true; parts.pop() }
    else if (part && part !== '.') parts.push(part)
  }
  return false
}

/** Answer boxes as 0-based line ranges: `open` is the `::: {#ans-…}` line, `close` its `:::`. */
function answerBoxes(source) {
  const lines = source.split('\n')
  const boxes = []
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^:::+\s*\{[^}]*#(ans-[A-Za-z0-9_-]+)[^}]*\}/)
    if (!open) continue
    let j = i + 1
    while (j < lines.length && !/^:::+\s*$/.test(lines[j])) j++
    boxes.push({ id: open[1], open: i, close: j })
    i = j
  }
  return boxes
}

/** The answer box whose inside holds `line`, or null. */
function answerBoxAt(source, line) {
  return answerBoxes(source).find(box => line > box.open && line < box.close) || null
}

// Quarto's visual editor re-serialises the whole document when it saves: a
// soft-wrapped paragraph becomes one line, display math joins onto one line,
// and an inline footnote `^[…]` becomes a `[^n]` reference whose text moves to
// a `[^n]: …` definition at the end of the document. The handout's own narrative
// then no longer matches its template line for line, though its words are all
// still there, in order. So a line is the handout's own when its words are one
// contiguous run of the template's words in the same stretch — after the same
// answer box, before the next one — with punctuation, escapes, emphasis and line
// breaks left to the serialiser. A moved footnote's definition is judged against
// the template's footnotes instead, since where it lands is the serialiser's
// choice and not the author's.
const FOOTNOTE_MARK = /\[\^[^\]\s]+\]:?/g
const NOTE_DEFINITION = /^\[\^[^\]\s]+\]:/
function words(text) {
  return ` ${(text.replace(FOOTNOTE_MARK, ' ').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(' ')} `
}

/** `text` with its inline footnotes `^[…]` taken out, and those footnotes. */
function inlineNotes(text) {
  const notes = []
  let rest = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '^' || text[i + 1] !== '[') { rest += text[i]; continue }
    let depth = 0, j = i + 1
    for (; j < text.length; j++) {
      if (text[j] === '[') depth++
      else if (text[j] === ']' && --depth === 0) break
    }
    notes.push(text.slice(i + 2, j))
    rest += ' '
    i = j
  }
  return { rest, notes }
}

/** A test of whether a line under box `id` is the template's own text. */
function templateText(template) {
  const lines = template.split('\n')
  const boxes = []
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^:::+\s*\{[^}]*#(ans-[A-Za-z0-9_-]+)[^}]*\}/)
    if (!open) continue
    let j = i + 1
    while (j < lines.length && !/^:::+\s*$/.test(lines[j])) j++
    boxes.push({ id: open[1], open: i, close: j })
    i = j
  }
  // Each stretch in both forms: as written, and with its inline footnotes out,
  // which is how the paragraph reads once the visual editor has moved them.
  const stretch = text => [words(text), words(inlineNotes(text).rest)]
  const stretches = new Map(boxes.map((box, n) => [box.id,
    stretch(lines.slice(box.close + 1, n + 1 < boxes.length ? boxes[n + 1].open : lines.length).join('\n'))]))
  const whole = stretch(template)
  const notes = inlineNotes(template).notes.map(words)
  return (id, line) => {
    const found = words(line)
    if (found === '  ') return true
    if (NOTE_DEFINITION.test(line.trim())) return notes.some(note => note.includes(found))
    return (stretches.get(id) || whole).some(text => text.includes(found))
  }
}

/**
 * Answers written underneath the box instead of inside it.
 *
 * His documents are narrative sections with several exercises inside each, so a
 * heading is not a problem boundary — the exercise is.
 *
 * **This needs the template the student started from, and without it makes no
 * claim.** Text under an answer block is the document's own narrative far more
 * often than it is a misplaced answer: on his week 0 handout, untouched, four
 * blocks are followed by prose or an `{r}` chunk that he wrote. Guessing from
 * shape alone refuses work that is perfectly fine, and a check that blocks a
 * correct hand-in is worse than the mistake it was meant to catch — a student
 * who cannot submit is stuck, a student with a stray answer loses one mark.
 *
 * Against the template the question is exact: text that is under an unanswered
 * block *and is not in the handout* is text the student typed there.
 */
function strayAnswers(source, template) {
  if (!template) return []
  const own = templateText(template)
  const lines = source.split('\n')
  const found = []
  let i = 0
  while (i < lines.length) {
    const open = lines[i].match(/^:::+\s*\{[^}]*#(ans-[A-Za-z0-9_-]+)[^}]*\}/)
    if (!open) { i++; continue }
    let j = i + 1
    const body = []
    while (j < lines.length && !/^:::+\s*$/.test(lines[j])) { body.push(lines[j]); j++ }
    const answered = body.some(line => line.trim() && !PLACEHOLDER.test(line))
    let k = j + 1
    const after = []
    while (k < lines.length && !/^:::+/.test(lines[k]) && !/^#{1,6}\s/.test(lines[k])) { after.push(lines[k]); k++ }
    const stray = after.map(line => line.trim()).filter(line => line && !own(open[1], line))
    if (!answered && stray.length) found.push({ id: open[1], firstLine: stray[0].slice(0, 60) })
    i = j + 1
  }
  return found
}

/**
 * Problems to fix, as sentences a student can act on. Empty means ready to hand in.
 * `exists` answers whether a referenced file is actually on disk, so this stays
 * free of any filesystem dependency and can be tested directly.
 */
function problems(source, exists, template) {
  const found = []
  for (const image of referencedImages(source)) {
    if (outsideFolder(image)) {
      found.push(`This references an image outside the homework folder: ${image}. It shows on your screen but would not be handed in. Put a copy in the same folder as the document and refer to it by its name.`)
    } else if (!exists(image)) {
      found.push(`This references an image that is not beside the document: ${image}. Put it in the same folder and check the name matches.`)
    }
  }
  for (const stray of strayAnswers(source, template)) {
    found.push(`Your answer to ${stray.id.replace(/^ans-/, '')} is underneath the answer box rather than inside it, so it would not be marked — "${stray.firstLine}…". Move it between the \`:::\` lines.`)
  }
  return found
}

/**
 * Things worth a look that do not stop the hand-in: a PDF answer that would not
 * arrive, and a PDF that would arrive but that no answer box shows the grader.
 * `folderPdfs` lists the PDFs sitting in the document's folder.
 */
function pdfWarnings(source, exists, folderPdfs = []) {
  const found = []
  for (const pdf of referencedPdfs(source)) {
    if (outsideFolder(pdf) || !exists(pdf)) {
      found.push(`This shows a PDF that is not in the homework folder: ${pdf}. It would not be handed in. Use Attach PDF to copy it beside the document.`)
    }
  }
  const lines = source.split('\n')
  const inBoxes = new Set(answerBoxes(source)
    .flatMap(box => referencedPdfs(lines.slice(box.open + 1, box.close).join('\n')))
    .map(pdf => pdf.replace(/^\.\//, '')))
  for (const name of folderPdfs) {
    if (!inBoxes.has(name)) {
      found.push(`${name} is in the homework folder, but no answer box shows it, so the grader will not see it. Put the cursor in the answer box it belongs to and use Attach PDF.`)
    }
  }
  return found
}

module.exports = { referencedImages, referencedPdfs, strayAnswers, problems, pdfWarnings, answerBoxes, answerBoxAt, outsideFolder }
