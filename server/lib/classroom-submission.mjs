import { unzipSync, strFromU8 } from 'fflate'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

import { isGeneratedSupportFilter } from './qmd-support-filters.mjs'
import { QUARTO_NAMES } from '../../shared/quarto-project-config.mjs'

// A submission is an archive, not a file: students get a template whose solution
// callouts are blanked, answer inside them, and photograph anything they did on
// paper — so the .qmd travels with the images it references.
//
// Everything here exists to tell a student what is wrong with their archive
// while they are still standing there to fix it. A missing photo discovered at
// marking time reads as an unanswered question.

const JUNK = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$)/
// Markdown images: ![alt](target "title"). The target stops at whitespace or ).
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?([^)>\s]+)>?[^)]*\)/g
const QUARTO_INCLUDE = /\{\{<\s*include\s+(?:"([^"]+)"|'([^']+)'|([^\s>]+))\s*>\}\}/g
// Answer blocks carry the exercise id that problem-by-problem marking groups by.
const ANSWER_ID = /:::\s*\{[^}]*#(ans-[A-Za-z0-9_-]+)[^}]*\}/g
// The question itself. Deleting one is the other half of the same mistake: the
// answer block survives with nothing stating what it answers. Matched in the
// fenced form every handout uses — `::: {#exr-… .callout-exercise}` — so a
// document written some other way is one we make no claim about.
const EXERCISE_ID = /:::\s*\{[^}]*#(exr-[A-Za-z0-9_-]+)[^}]*\}/g
const REMOTE = /^(https?:|data:|mailto:|#)/i
// A handout's front matter names its Lua filters. Unlike an image, a filter the
// archive does not carry is FATAL: pandoc refuses the render outright, after the
// whole document has knitted, so the work is complete and the page is lost —
// and it happens on the server, where the student never sees it. Checked here
// so they are told while they can still re-zip.
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---/
const FILTERS_BLOCK = /^filters\s*:\s*\r?\n((?:[ \t]+-[^\n]*\r?\n?)+)/m
const FILTER_ITEM = /^[ \t]+-\s*(['"]?)([^'"\n]+)\1\s*$/
// What a blanked answer block holds before anyone types in it, from his own
// bin/make-handout.py.
const PLACEHOLDER = /^\s*\*?\(?your answer here\)?\*?\s*$/i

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
 * A student who types under the closing fence gets a perfect preview and an
 * empty extraction, and Quarto reports nothing: it is valid markup, just not an
 * answer. His documents are narrative sections with several exercises inside
 * each, so a heading is not a problem boundary — the exercise is.
 *
 * **It needs the template the student started from, and without one it makes no
 * claim.** An earlier version guessed from shape alone — an unanswered block
 * with prose under it — and on his week 0 handout, untouched, it refused four
 * blocks: the prose and `{r}` chunks under them are his own narrative. Nothing
 * about their shape distinguishes them from a misplaced answer, because there is
 * nothing to distinguish. **Refusing a correct hand-in is the worse failure** —
 * a stray answer costs a mark, while a student who cannot submit is stuck before
 * a deadline, told to move text that is not theirs.
 *
 * Against the template it is exact rather than heuristic: text under an
 * unanswered block that is not in the handout is text the student put there.
 */
export function strayAnswers(source, template) {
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

function isUnsafeEntry(name) {
  if (path.isAbsolute(name) || /^[A-Za-z]:/.test(name)) return true
  return /[\\\0]/.test(name) || name.split('/').includes('..')
}

/** Inspect an already-built hand-in. Source and frozen templates are not inputs. */
export function inspectBuiltSubmissionArchive(bytes, { pagePath = null } = {}) {
  let entries
  try { entries = unzipSync(new Uint8Array(bytes)) }
  catch (error) {
    return { ok: false, errors: [`The uploaded ZIP could not be read: ${error.message}`] }
  }
  const unsafe = Object.keys(entries).filter(name => isUnsafeEntry(name)
    || path.posix.normalize(name) !== name)
  if (unsafe.length) return { ok: false, errors: [`The archive contains unsafe paths: ${unsafe.join(', ')}.`] }
  const files = Object.keys(entries).filter(name => !JUNK.test(name) && !name.endsWith('/'))
  const html = files.filter(name => /\.html?$/i.test(name))
  const page = pagePath || (html.length === 1 ? html[0] : null)
  if (!page || !html.includes(page)) {
    return { ok: false, errors: [pagePath
      ? `The rendered entry page ${pagePath} is not an HTML file in this ZIP.`
      : 'This ZIP needs its rendered HTML entry page. Use Homework: Submit to build and hand in the document from Positron.'] }
  }
  const rendered = strFromU8(entries[page])
  const answerIds = [...new Set([...rendered.matchAll(/\bid\s*=\s*(["'])(ans-[A-Za-z0-9_-]+)\1/g)].map(match => match[2]))]
  const qmds = files.filter(name => /\.qmd$/i.test(name))
  const sourcePage = page.replace(/\.html?$/i, '.qmd')
  const qmdPath = qmds.includes(sourcePage) ? sourcePage : qmds.length === 1 ? qmds[0] : null
  let title = null
  if (qmdPath) {
    const frontMatter = strFromU8(entries[qmdPath]).match(FRONT_MATTER)?.[1]
    if (frontMatter) {
      try {
        const meta = parseYaml(frontMatter)
        if (typeof meta?.title === 'string') title = meta.title
      } catch { /* The submitted rendered file remains the hand-in. */ }
    }
  }
  return { ok: true, errors: [], entries, files, pagePath: page, qmdPath, answerIds, title }
}

/**
 * The document with code removed, for asking what it *refers to*.
 *
 * An image written inside backticks is being shown to the reader, not included:
 * his week 0 handout tells students to write `![](my-photo.png)`, and reading
 * that as a real reference refuses every hand-in for that assignment over a
 * photo nobody ever had. Fenced blocks go too — an `{r}` chunk that prints
 * markdown is the same situation.
 */
function withoutCode(source) {
  return source
    .replace(/^[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, '')
    .replace(/`[^`\n]*`/g, '')
}

/**
 * Answer blocks the template wrote that this submission no longer has.
 *
 * The template carries one blanked answer block per exercise, so an id that is
 * in the template and not in the submission is a block the student deleted —
 * and the mark for that question would silently go missing. Caught here, they
 * are told while they can still fix it.
 *
 * Judged against the template's own answer blocks rather than against its
 * exercises, for the same reason the rest of this file refuses to guess: an
 * exercise the template never wrote an answer box for is an authoring slip, and
 * blocking a student for it would charge them for someone else's mistake.
 */
export function missingAnswers(template, answerIds) {
  return missingFrom(template, ANSWER_ID, answerIds)
}

/**
 * Exercises the template declares that this submission no longer has.
 *
 * The same invariant from the other side: an answer with its question deleted
 * says nothing about what was asked, and the marking surface pairs the two by
 * id. Skip, 01:16:07: "Students should not be deleting exercise blocks and
 * students should not be deleting the corresponding answer blocks."
 */
export function missingExercises(template, exerciseIds) {
  return missingFrom(template, EXERCISE_ID, exerciseIds)
}

function missingFrom(template, pattern, present) {
  if (!template) return []
  const held = new Set(present)
  const expected = [...template.matchAll(pattern)].map(match => match[1])
  return [...new Set(expected)].filter(id => !held.has(id))
}

/**
 * The local files a document's front matter names for its render header.
 *
 * A missing one is not fatal at render the way a missing filter is — Quarto
 * drops it and renders on — which is worse: the page builds, and the math the
 * header exists to define renders as red literal commands. So declared
 * headers are checked here, where the student can still re-zip, like the
 * filters below.
 *
 * The forms Quarto admits: a scalar, a list of paths, and list entries
 * carrying `file:` (a path) or `text:` (inline content, no file to carry).
 * Remote entries name no local file. Read from the parsed front matter
 * rather than the prose, which is where they are declared.
 */
export function declaredHeaderFiles(source) {
  const block = source.match(FRONT_MATTER)?.[1]
  if (!block) return []
  let meta
  try { meta = parseYaml(block) } catch { return [] }
  if (!meta || typeof meta !== 'object') return []
  const declared = []
  const collect = value => { if (value !== undefined) declared.push(value) }
  collect(meta['include-in-header'])
  const format = meta.format
  if (format && typeof format === 'object' && !Array.isArray(format)) {
    collect(format.html?.['include-in-header'])
  }
  const files = []
  for (const value of declared) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' && item && !REMOTE.test(item)) files.push(item)
      else if (item && typeof item === 'object' && typeof item.file === 'string' && item.file && !REMOTE.test(item.file)) files.push(item.file)
    }
  }
  return files
}

export function parseQmdReferences(source) {
  const images = []
  const includes = []
  const prose = withoutCode(source)
  for (const match of prose.matchAll(MARKDOWN_IMAGE)) {
    const target = decodeURIComponent(match[1].trim())
    if (!REMOTE.test(target)) images.push(target)
  }
  for (const match of prose.matchAll(QUARTO_INCLUDE)) {
    const target = decodeURIComponent((match[1] || match[2] || match[3]).trim())
    if (!REMOTE.test(target)) includes.push(target)
  }
  // Read off the front matter rather than the prose, which is where they are
  // declared and why `withoutCode` never saw them.
  const filters = []
  const frontMatter = source.match(FRONT_MATTER)?.[1]
  for (const line of (frontMatter?.match(FILTERS_BLOCK)?.[1] || '').split('\n')) {
    const target = line.match(FILTER_ITEM)?.[2]?.trim()
    if (target && !REMOTE.test(target)) filters.push(target)
  }
  const answerIds = [...source.matchAll(ANSWER_ID)].map(match => match[1])
  const exerciseIds = [...source.matchAll(EXERCISE_ID)].map(match => match[1])
  return { images, includes, filters, headers: declaredHeaderFiles(source), answerIds, exerciseIds }
}

/**
 * Read an uploaded archive and decide whether it can be marked.
 *
 * Returns { ok, errors, qmdPath, answerIds, files }. `errors` holds plain
 * sentences naming what to fix, because that list is what the student reads.
 * A bad archive is a reported error, never a thrown one.
 */
export function inspectSubmissionArchive(bytes, { template = null } = {}) {
  const errors = []
  let unpacked
  try {
    unpacked = unzipSync(new Uint8Array(bytes))
  } catch (error) {
    // Fallback path: the student gets a sentence they can act on. The underlying
    // reason still reaches the log, so a real fault (truncated upload, out of
    // memory) is not silently reported to them as a malformed archive.
    console.error('[classroom] could not read submission archive:', error)
    return { ok: false, errors: ['This file is not a readable zip archive.'], qmdPath: null, answerIds: [], files: [] }
  }

  const unsafe = Object.keys(unpacked).filter(isUnsafeEntry)
  if (unsafe.length) {
    return { ok: false, errors: [`The archive contains unsafe paths: ${unsafe.join(', ')}.`], qmdPath: null, answerIds: [], files: [] }
  }

  const names = Object.keys(unpacked).filter(name => !JUNK.test(name) && !name.endsWith('/'))
  const qmds = names.filter(name => name.toLowerCase().endsWith('.qmd'))

  if (qmds.length === 0) errors.push('The archive has no .qmd file. Upload the assignment document you filled in, with any images alongside it.')
  if (qmds.length === 0) return { ok: false, errors, qmdPath: null, answerIds: [], files: names }

  const answerFiles = qmds.map(name => ({ name, ...parseQmdReferences(strFromU8(unpacked[name])) }))
    .filter(file => file.answerIds.length > 0)
  if (answerFiles.length !== 1) {
    errors.push(answerFiles.length === 0
      ? 'The archive has no QMD with answer blocks. Upload the assignment document you filled in.'
      : `The archive has answer blocks in ${answerFiles.length} QMD files (${answerFiles.map(file => file.name).join(', ')}). It should hold one assignment QMD plus any included QMD files.`)
    return { ok: false, errors, qmdPath: null, answerIds: [], files: names }
  }

  const qmdPath = answerFiles[0].name
  const answerIds = answerFiles[0].answerIds
  const exerciseIds = answerFiles[0].exerciseIds

  // Image targets are written relative to the .qmd, which is how the student
  // sees them in their own editor.
  const present = new Set(names)
  const missing = []
  const missingHeaders = []
  const pending = [qmdPath]
  const checked = new Set()
  // The Quarto project root for the answer document: the nearest ancestor dir
  // of the qmd, itself included, holding a project config member. This is the
  // rule the renderer applies -- the build runs `quarto render <root>` and
  // "Quarto reads the project config itself" (build-quarto-root.mjs:68-82),
  // discovering the project upward from the document -- so the gate discovers
  // the same root from the member set. The qmd's first directory is NOT the
  // root in general: an unwrapped package keeps its config at the archive
  // root with the document under chapters/, and a deeper wrapper follows its
  // own config. Null when no ancestor carries a config.
  const configRoot = (() => {
    const parts = qmdPath.split('/').slice(0, -1)
    for (let depth = parts.length; depth >= 0; depth--) {
      const dir = parts.slice(0, depth).join('/')
      const prefix = dir === '' ? '' : `${dir}/`
      if (QUARTO_NAMES.some(name => present.has(`${prefix}${name}`))) return dir
    }
    return null
  })()
  while (pending.length) {
    const current = pending.shift()
    if (checked.has(current)) continue
    checked.add(current)
    const base = path.posix.dirname(current)
    const { images, includes, filters, headers } = parseQmdReferences(strFromU8(unpacked[current]))
    // Declared header files resolve exactly as the references below do —
    // beside the declaring document, or from the project root when rooted —
    // but a missing one is reported separately: it names its declaring
    // document, because that is who has to re-zip with it included.
    for (const target of [...new Set(headers)]) {
      const rooted = target.startsWith('/')
      const joined = rooted
        ? (configRoot === null ? null : `${configRoot === '' ? '' : `${configRoot}/`}${target.replace(/^\/+/, '')}`)
        : (base === '.' ? target : `${base}/${target}`)
      const resolved = joined === null ? null : path.posix.normalize(joined)
      const escapes = rooted && (resolved === null || resolved === '.' || resolved.startsWith('../') || path.posix.isAbsolute(resolved) || (configRoot !== '' && resolved !== configRoot && !resolved.startsWith(`${configRoot}/`)))
      if (escapes || resolved === null || !present.has(resolved)) {
        if (!missingHeaders.some(entry => entry.from === current && entry.target === target)) {
          missingHeaders.push({ from: current, target })
        }
      }
    }
    // Filters join the walk but are never followed: a `.lua` has no references
    // of its own that this reads, and only a `.qmd` include recurses below.
    for (const target of [...new Set([...images, ...includes, ...filters])]) {
      // A LEADING SLASH IS PROJECT-ROOT-RELATIVE, NOT INCLUDING-FILE-RELATIVE.
      // Mirror of scanMarkdownDependencyClosure's rooted rule: quarto resolves
      // `/shared/x` from the project root wherever it is written. With no
      // config root, a rooted reference is unresolvable and refused; anything
      // escaping the root is refused as missing, never followed out.
      const rooted = target.startsWith('/')
      const joined = rooted
        ? (configRoot === null ? null : `${configRoot === '' ? '' : `${configRoot}/`}${target.replace(/^\/+/, '')}`)
        : (base === '.' ? target : `${base}/${target}`)
      const resolved = joined === null ? null : path.posix.normalize(joined)
      const escapes = rooted && (resolved === null || resolved === '.' || resolved.startsWith('../') || path.posix.isAbsolute(resolved) || (configRoot !== '' && resolved !== configRoot && !resolved.startsWith(`${configRoot}/`)))
      if (escapes || resolved === null || !present.has(resolved)) {
        // A filter the course tooling generates into `<stem>.qmd.support/` is
        // NOT a reason to refuse the hand-in, because the render path drops it
        // when it is absent — `withoutAbsentSupportFilters`, same predicate.
        // Refusing here while the renderer tolerated it stranded a real
        // submission on 2026-09-19: renderable, and un-re-submittable through
        // the only route that can give it a new revision. A student cannot be
        // expected to carry a directory they never knew they had.
        //
        // Images and other includes still refuse. Those the render genuinely
        // needs, and a page missing one is wrong rather than merely noisy.
        if (filters.includes(target) && isGeneratedSupportFilter(target)) continue
        missing.push(target)
      } else if (includes.includes(target) && resolved.toLowerCase().endsWith('.qmd')) {
        pending.push(resolved)
      }
    }
  }

  if (missing.length) {
    errors.push(`${qmdPath} references ${missing.length === 1 ? 'a file that is not' : 'files that are not'} in the archive: ${[...new Set(missing)].join(', ')}. Add ${missing.length === 1 ? 'it' : 'them'} next to the .qmd and zip it again.`)
  }
  for (const { from, target } of missingHeaders) {
    errors.push(`${from} declares ${target} in include-in-header, but the archive does not contain that file. This upload was not accepted, and any submission already accepted for this assignment is unchanged.`)
  }
  for (const stray of strayAnswers(strFromU8(unpacked[qmdPath]), template)) {
    errors.push(`Your answer to ${stray.id.replace(/^ans-/, '')} is underneath the answer box rather than inside it, so it would not be marked — "${stray.firstLine}…". Move it between the \`:::\` lines.`)
  }
  if (answerIds.length === 0) {
    errors.push(`${qmdPath} has no answer blocks. Write your answers inside the blanked solution callouts from the template rather than replacing them.`)
  } else {
    const deleted = missingAnswers(template, answerIds)
    if (deleted.length) {
      const exercises = deleted.map(id => id.replace(/^ans-/, ''))
      errors.push(`${qmdPath} is missing the answer ${deleted.length === 1 ? 'block' : 'blocks'} for ${exercises.join(', ')}. ${deleted.length === 1 ? 'That block is' : 'Those blocks are'} in the template you started from; put ${deleted.length === 1 ? 'it' : 'them'} back and write your answer inside.`)
    }
  }
  const dropped = missingExercises(template, exerciseIds)
  if (dropped.length) {
    errors.push(`${qmdPath} is missing the question ${dropped.length === 1 ? 'block' : 'blocks'} for ${dropped.join(', ')}. ${dropped.length === 1 ? 'It is' : 'They are'} in the template you started from; put ${dropped.length === 1 ? 'it' : 'them'} back, above your answer.`)
  }

  // `entries` rides along so accepting a submission does not unzip a second
  // time — and so the bytes that were validated are the bytes that get stored.
  return { ok: errors.length === 0, errors, qmdPath, answerIds, files: names, entries: unpacked }
}
