import fs from 'node:fs'
import path from 'node:path'
import { fileWriteTargets } from './course-lock.mjs'
import { checkDeckSlidePreservation, isQmdDeck, SLIDE_CUT_ROUTE } from './deck-slide-preservation.mjs'

function editPair(edit) {
  const oldText = edit?.old_string ?? edit?.TargetContent ?? edit?.Target ?? edit?.oldText
  const nextText = edit?.new_string ?? edit?.ReplacementContent ?? edit?.Replacement ?? edit?.newText
  if (typeof oldText !== 'string' || !oldText || typeof nextText !== 'string') {
    throw new Error('the edit does not supply an old and new text pair')
  }
  return { oldText, nextText }
}

function editReplaceAll(edit, defaultReplaceAll = false) {
  if (edit?.replace_all !== undefined) return Boolean(edit.replace_all)
  if (edit?.AllowMultiple !== undefined) return Boolean(edit.AllowMultiple)
  return defaultReplaceAll
}

function replace(source, edit, { defaultReplaceAll = false } = {}) {
  const { oldText, nextText } = editPair(edit)
  if (!source.includes(oldText)) throw new Error('the old text is absent from the current file')
  if (editReplaceAll(edit, defaultReplaceAll)) return source.split(oldText).join(nextText)
  if (source.indexOf(oldText) !== source.lastIndexOf(oldText)) throw new Error('the old text matches more than once')
  return source.replace(oldText, () => nextText)
}

// AGY `edit_file` Edits locate every Target against the pre-call file and
// forbid overlapping spans rather than chaining edits sequentially.
function applySimultaneousEdits(source, edits, { defaultReplaceAll = false } = {}) {
  if (!edits.length) throw new Error('the edit does not supply an old and new text pair')
  const spans = []
  for (const edit of edits) {
    const { oldText, nextText } = editPair(edit)
    const replaceAll = editReplaceAll(edit, defaultReplaceAll)
    let from = 0
    let count = 0
    while (from <= source.length) {
      const idx = source.indexOf(oldText, from)
      if (idx < 0) break
      spans.push({ start: idx, end: idx + oldText.length, nextText })
      count++
      from = idx + oldText.length
    }
    if (count === 0) throw new Error('the old text is absent from the current file')
    if (!replaceAll && count > 1) throw new Error('the old text matches more than once')
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end)
  for (let i = 1; i < spans.length; i++) {
    if (spans[i - 1].end > spans[i].start) throw new Error('the edits overlap in the current file')
  }
  let out = source
  for (let i = spans.length - 1; i >= 0; i--) {
    const { start, end, nextText } = spans[i]
    out = out.slice(0, start) + nextText + out.slice(end)
  }
  return out
}

// Codex patches carry complete old/new lines per hunk. Apply those hunks in
// memory only; the native tool remains responsible for the actual file write.
function patched(source, text, target) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line === `*** Update File: ${target}` || line === `*** Delete File: ${target}`)
  if (start < 0) throw new Error('the patch does not name an existing-file operation')
  if (lines[start].startsWith('*** Delete File:')) return ''
  const body = []
  for (let i = start + 1; i < lines.length && !/^\*\*\* (?:Update File|Add File|Delete File|End Patch):?/.test(lines[i]); i++) body.push(lines[i])
  let old = [], next = [], cursor = 0
  const flush = () => {
    if (!old.length && !next.length) return
    const current = source.split('\n')
    let at = -1
    for (let i = cursor; i <= current.length - old.length; i++) {
      if (old.every((line, j) => current[i + j] === line)) { at = i; break }
    }
    if (at < 0 || !old.length) throw new Error('the patch hunk cannot be matched against the current deck')
    current.splice(at, old.length, ...next)
    source = current.join('\n'); cursor = at + next.length; old = []; next = []
  }
  for (const line of body) {
    if (line.startsWith('@@')) { flush(); continue }
    if (line.startsWith('*** Move to:')) throw new Error('moving the deck file needs an explicit source operation')
    if (line === '*** End of File' || line === '') continue
    if (line[0] === ' ' || line[0] === '-') old.push(line.slice(1))
    if (line[0] === ' ' || line[0] === '+') next.push(line.slice(1))
  }
  flush()
  return source
}

export function decideDeckSlideEdit({ toolName, toolInput = {}, cwd = process.cwd() }) {
  const targets = fileWriteTargets(toolName, toolInput).filter(file => /\.qmd$/i.test(file))
  for (const target of targets) {
    const file = path.resolve(cwd, target)
    let before
    try { before = fs.readFileSync(file, 'utf8') } catch (error) {
      if (error.code === 'ENOENT') continue
      return { allow: false, reason: `Cannot inspect deck ${target}: ${error.message}` }
    }
    if (!isQmdDeck(before, file)) continue
    try {
      let after
      if (toolName === 'apply_patch' || toolName === 'patch') {
        const text = typeof toolInput === 'string' ? toolInput : toolInput.patch ?? toolInput.input ?? toolInput.raw ?? toolInput.command ?? ''
        after = patched(before, text, target)
      } else if (['Write', 'write_file', 'write', 'write_to_file'].includes(toolName)) {
        after = toolInput.content ?? toolInput.Content ?? toolInput.FileContent
        if (typeof after !== 'string') throw new Error('the write does not supply file content')
      } else {
        const agyEditFile = toolName === 'edit_file' || Array.isArray(toolInput.Edits) || toolInput.Target !== undefined
        if (Array.isArray(toolInput.Edits)) {
          after = applySimultaneousEdits(before, toolInput.Edits, { defaultReplaceAll: true })
        } else {
          const edits = toolInput.edits ?? toolInput.ReplacementChunks ?? [toolInput]
          after = edits.reduce((source, edit) => replace(source, edit, { defaultReplaceAll: agyEditFile }), before)
        }
      }
      const verdict = checkDeckSlidePreservation(before, after)
      if (!verdict.allow) return { allow: false, reason: `${target}: ${verdict.reason}` }
    } catch (error) {
      return { allow: false, reason: `Cannot check slide preservation for ${target}: ${error.message}. No edit was authorized. ${SLIDE_CUT_ROUTE}` }
    }
  }
  return { allow: true }
}
