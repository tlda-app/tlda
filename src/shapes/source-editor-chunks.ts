import type { EditorState } from '@codemirror/state'

const CHUNK_OPEN = /^\s*(`{3,}|~{3,})\s*\{r[\s,}]/i

/**
 * The R chunk that opens on line `n`: its body from the end of the opening
 * fence line to the end of the closing fence, or null when line `n` opens no
 * closed R chunk.
 */
export function rChunkStartingAt(state: EditorState, n: number): { from: number; to: number; closeLine: number } | null {
  const doc = state.doc
  const open = CHUNK_OPEN.exec(doc.line(n).text)
  if (!open) return null
  const fence = open[1]
  for (let m = n + 1; m <= doc.lines; m++) {
    const text = doc.line(m).text.trim()
    if (text.length >= fence.length && text[0] === fence[0] && /^(`+|~+)$/.test(text)) {
      return { from: doc.line(n).to, to: doc.line(m).to, closeLine: m }
    }
  }
  return null
}

/**
 * The R chunks' bodies, from the end of the opening fence line to the end of
 * the closing fence. Read from the lines themselves: a fence is a line, and
 * waiting for the parser to reach the end of a long deck can run out of time
 * on a busy machine, which left every chunk open.
 */
export function rChunkRanges(state: EditorState): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = []
  for (let n = 1; n <= state.doc.lines; n++) {
    const chunk = rChunkStartingAt(state, n)
    if (!chunk) continue
    ranges.push({ from: chunk.from, to: chunk.to })
    n = chunk.closeLine
  }
  return ranges
}
