import type { EditorState } from '@codemirror/state'

/**
 * The R chunks' bodies, from the end of the opening fence line to the end of
 * the closing fence. Read from the lines themselves: a fence is a line, and
 * waiting for the parser to reach the end of a long deck can run out of time
 * on a busy machine, which left every chunk open.
 */
export function rChunkRanges(state: EditorState): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = []
  const doc = state.doc
  for (let n = 1; n <= doc.lines; n++) {
    const open = /^\s*(`{3,}|~{3,})\s*\{r[\s,}]/i.exec(doc.line(n).text)
    if (!open) continue
    const fence = open[1]
    for (let m = n + 1; m <= doc.lines; m++) {
      const text = doc.line(m).text.trim()
      if (text.length >= fence.length && text[0] === fence[0] && /^(`+|~+)$/.test(text)) {
        ranges.push({ from: doc.line(n).to, to: doc.line(m).to })
        n = m
        break
      }
    }
  }
  return ranges
}
