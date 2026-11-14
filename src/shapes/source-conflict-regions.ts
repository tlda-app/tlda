// Where a held source conflict is, and what is on each side of it. Pure: the
// editor hands in the texts it already holds and renders what comes back.
import { Chunk } from '@codemirror/merge'
import { Text } from '@codemirror/state'

export type ConflictRegion = {
  /** First line of the region in the text the editor is showing (1-based). */
  line: number
  /** Last line of the region in that text (inclusive). */
  endLine: number
  /** Your side, as lines. Empty when your side deleted the lines. */
  yours: string[]
  /** The other side, as lines. Empty when that side deleted the lines. */
  theirs: string[]
  /** What the markers call each side, when the text carries markers. */
  yoursLabel?: string
  theirsLabel?: string
}

export type ConflictMode = 'markers' | 'merge-view' | 'held'

const START = /^<{7}(?: (.*))?$/
const MIDDLE = /^={7}$/
const END = /^>{7}(?: (.*))?$/

function splitLines(text: string) {
  return text.split(/\r?\n/)
}

/**
 * Git conflict blocks in `text`. With `side` unset, line numbers are of `text`
 * itself (the markers are in the editor). With a side, they are of the text the
 * merge view shows: `text` with every block replaced by that side.
 */
export function markerConflictRegions(text: string, side?: 'ours' | 'theirs'): ConflictRegion[] {
  const lines = splitLines(text)
  const regions: ConflictRegion[] = []
  let shown = 0 // lines of the shown text emitted so far
  for (let i = 0; i < lines.length; i++) {
    const start = START.exec(lines[i])
    if (!start) { shown += 1; continue }
    let middle = -1
    let end = -1
    for (let j = i + 1; j < lines.length; j++) {
      if (middle < 0 && MIDDLE.test(lines[j])) middle = j
      else if (middle >= 0 && END.test(lines[j])) { end = j; break }
    }
    if (middle < 0 || end < 0) { shown += 1; continue }
    const yours = lines.slice(i + 1, middle)
    const theirs = lines.slice(middle + 1, end)
    const kept = side === 'ours' ? yours.length : side === 'theirs' ? theirs.length : end - i + 1
    const line = shown + 1
    regions.push({
      line,
      endLine: line + Math.max(kept, 1) - 1,
      yours,
      theirs,
      ...(start[1] ? { yoursLabel: start[1] } : {}),
      ...(END.exec(lines[end])?.[1] ? { theirsLabel: END.exec(lines[end])![1] } : {}),
    })
    shown += kept
    i = end
  }
  return regions
}

/**
 * A held conflict carries no markers: the editor holds your text and the server
 * holds the accepted text. Each place they differ is a region, numbered in the
 * text the editor is showing.
 */
export function heldConflictRegions(yoursText: string, acceptedText: string): ConflictRegion[] {
  const yours = Text.of(splitLines(yoursText))
  const accepted = Text.of(splitLines(acceptedText))
  return Chunk.build(yours, accepted).map((chunk) => {
    // Chunk ends point one past the last line's break; an empty side has
    // from === to. Line bounds are read from the side's own document.
    const yoursLines = chunk.fromA < chunk.toA
      ? yours.sliceString(chunk.fromA, Math.min(chunk.toA, yours.length)).replace(/\n$/, '').split('\n')
      : []
    const theirsLines = chunk.fromB < chunk.toB
      ? accepted.sliceString(chunk.fromB, Math.min(chunk.toB, accepted.length)).replace(/\n$/, '').split('\n')
      : []
    const line = yours.lineAt(Math.min(chunk.fromA, yours.length)).number
    return { line, endLine: line + Math.max(yoursLines.length, 1) - 1, yours: yoursLines, theirs: theirsLines }
  })
}

const PREVIEW_CHARS = 48

/** One side of a region in a few words: its first non-blank line, or what it did. */
export function sidePreview(lines: string[]) {
  if (lines.length === 0) return 'deletes these lines'
  const first = lines.find((line) => line.trim()) ?? ''
  if (!first.trim()) return `${lines.length} blank line${lines.length === 1 ? '' : 's'}`
  const trimmed = first.trim()
  const clipped = trimmed.length > PREVIEW_CHARS ? `${trimmed.slice(0, PREVIEW_CHARS - 1)}…` : trimmed
  const more = lines.length > 1 ? ` (+${lines.length - 1} line${lines.length === 2 ? '' : 's'})` : ''
  return `“${clipped}”${more}`
}

const CONTEXT_CHARS = 16

function clip(text: string, leading: boolean, trailing: boolean) {
  const flat = text.replace(/\n/g, ' ⏎ ')
  const clipped = flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS - 1)}…` : `${flat}${trailing ? '…' : ''}`
  return `“${leading ? '…' : ''}${clipped}”`
}

/**
 * Both sides of a region, each shown from just before where they first differ,
 * so an edit at the end of a long line is visible rather than its shared start.
 */
export function regionPreviews(region: Pick<ConflictRegion, 'yours' | 'theirs'>) {
  if (region.yours.length === 0 || region.theirs.length === 0) {
    return { yours: sidePreview(region.yours), theirs: sidePreview(region.theirs) }
  }
  const a = region.yours.join('\n')
  const b = region.theirs.join('\n')
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  let start = Math.max(0, prefix - CONTEXT_CHARS)
  // Begin at a word: the space at or before the context start.
  const space = start > 0 ? a.lastIndexOf(' ', start) : -1
  if (space > 0 && prefix - space <= CONTEXT_CHARS * 2) start = space + 1
  const side = (text: string) => {
    const end = Math.max(text.length - suffix, Math.min(text.length, prefix + CONTEXT_CHARS))
    return clip(text.slice(start, end), start > 0, end < text.length)
  }
  return { yours: side(a), theirs: side(b) }
}

export type ServerConflictRow = {
  file?: string
  status?: string
  source?: string
  at?: string
  owner?: { participant?: string; daemonKey?: string; machineId?: string; id?: string }
}

export type ConflictNotice = {
  title: string
  regionsLine: string
  regions: { line: number; label: string; yours: string; theirs: string }[]
  yoursName: string
  theirsName: string
  reported: string | null
  choice: string
}

function shortRevision(revision: string | null | undefined) {
  return revision && /^[0-9a-f]{7,}$/i.test(revision) ? revision.slice(0, 7) : null
}

function rowParty(row: ServerConflictRow) {
  const owner = row.owner || {}
  return owner.participant || owner.daemonKey || owner.machineId || owner.id || null
}

/**
 * What the conflict notice says, from what the editor holds: the file, its
 * regions, the revision it is held against, and any server conflict row for
 * the file.
 */
export function conflictNotice({
  file,
  mode,
  regions,
  acceptedRevision,
  serverRows = [],
  acceptedError = null,
}: {
  file: string
  mode: ConflictMode
  regions: ConflictRegion[] | null
  acceptedRevision?: string | null
  serverRows?: ServerConflictRow[]
  acceptedError?: string | null
}): ConflictNotice {
  const rev = shortRevision(acceptedRevision)
  const yoursName = 'your edit'
  const theirsName = rev ? `the accepted version (${rev})` : 'the accepted version'
  const rows = serverRows.filter((row) => row && row.file === file && row.status !== 'refused')
  const reported = rows.length
    ? `Server reports a conflict on this file from ${rows.map((row) => {
        const party = rowParty(row) || 'an unnamed writer'
        const source = row.source && row.source !== 'source-authority' ? ` via ${row.source}` : ''
        const at = row.at ? ` at ${row.at}` : ''
        return `${party}${source}${at}`
      }).join('; ')}`
    : null
  const what = mode === 'held' ? 'place' : 'region'
  let regionsLine: string
  if (regions === null) {
    regionsLine = acceptedError
      ? `Where: unknown — the accepted version could not be read: ${acceptedError}`
      : 'Where: reading the accepted version…'
  } else if (regions.length === 0) {
    regionsLine = mode === 'held'
      ? `Your text now matches ${theirsName}; nothing differs.`
      : 'No conflict regions remain in the text.'
  } else {
    const plural = regions.length === 1 ? what : `${what}s`
    regionsLine = mode === 'held'
      ? `${regions.length} ${plural} where your text differs from ${theirsName}:`
      : `${regions.length} conflicting ${plural}:`
  }
  const choice = mode === 'held'
    ? 'Choice applies to the whole file and publishes it.'
    : 'Choice puts that side in every region of the file; then press resolved to publish.'
  return {
    title: `Conflict in ${file}`,
    regionsLine,
    regions: (regions || []).map((region) => ({
      line: region.line,
      label: region.endLine > region.line ? `L${region.line}–${region.endLine}` : `L${region.line}`,
      ...regionPreviews(region),
    })),
    yoursName,
    theirsName,
    reported,
    choice,
  }
}
