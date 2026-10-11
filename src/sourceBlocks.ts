/** Where a block of Quarto/Markdown source ends, read from the source itself. */

const CODE_FENCE_RE = /^\s*(`{3,}|~{3,})/
const DIV_FENCE_RE = /^\s*:::/
const DISPLAY_MATH_RE = /^\s*\$\$\s*$/
const ATX_HEADING_RE = /^\s{0,3}#{1,6}(\s|$)/

/**
 * The line (1-based, inclusive) where the block starting on `line` ends, read
 * from the source: a heading at itself, a code fence or `$$` at its closing
 * delimiter, anything else at the line before a blank line, a heading or a `:::`
 * fence. Not from the page: the page may hide what follows (a solution, to a
 * student), and the next block it shows can be a hundred lines on.
 */
export function blockEnd(lines: string[], line: number): number {
  let i = line - 1
  if (i < 0 || i >= lines.length) return Math.max(0, Math.min(line, lines.length))
  const fence = CODE_FENCE_RE.exec(lines[i])
  if (fence) {
    for (let j = i + 1; j < lines.length; j++) if (lines[j].trim().startsWith(fence[1])) return j + 1
    return lines.length
  }
  // A heading is a block of its own, even with text right under it.
  if (ATX_HEADING_RE.test(lines[i])) return i + 1
  while (i < lines.length) {
    if (DISPLAY_MATH_RE.test(lines[i])) {
      let j = i + 1
      while (j < lines.length && !DISPLAY_MATH_RE.test(lines[j])) j++
      i = Math.min(j, lines.length - 1)
    }
    const next = lines[i + 1]
    if (next == null || !next.trim() || DIV_FENCE_RE.test(next) || ATX_HEADING_RE.test(next)) return i + 1
    i++
  }
  return lines.length
}
