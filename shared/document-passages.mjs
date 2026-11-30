/**
 * Where in a document a search hit is: the passage, not the file.
 *
 * A passage is one to three consecutive paragraphs (runs of non-blank lines)
 * that together hold every search term, reported at the line it starts on.
 * Three because a solution names "bias" in one paragraph and "variance" in the
 * next; more than that and the terms are not about one thing.
 *
 * Search used to answer with the whole file and no line, so a hit could not
 * be opened at its place (find-and-cards spec, §2).
 */
const MAX_SPAN = 3

/** The most a passage can add to its file's score: the phrase, in one paragraph. */
export const PASSAGE_SCORE_MAX = 80 + (MAX_SPAN - 1) * 15

export function documentBlocks(text) {
  const lines = String(text || '').split('\n')
  const blocks = []
  let start = -1
  for (let i = 0; i <= lines.length; i++) {
    const blank = i === lines.length || !lines[i].trim()
    if (!blank && start < 0) start = i
    if (blank && start >= 0) {
      blocks.push({ start: start + 1, end: i, text: lines.slice(start, i).join('\n') })
      start = -1
    }
  }
  return blocks
}

/**
 * Passages of `text` holding every one of `terms` (lowercase), best first:
 * the phrase itself beats scattered words, and fewer paragraphs beat more.
 * Passages never overlap.
 */
export function documentPassages(text, terms, phrase = '', limit = Infinity) {
  const want = terms.filter(Boolean)
  if (want.length === 0) return []
  const blocks = documentBlocks(text)
  const lower = blocks.map(block => block.text.toLowerCase())
  const found = []
  const bestScore = (phrase ? 80 : 0) + (MAX_SPAN - 1) * 15
  let bestCount = 0
  for (let i = 0; i < blocks.length; i++) {
    if (!want.some(term => lower[i].includes(term))) continue
    let j = i
    let joined = lower[i]
    while (!want.every(term => joined.includes(term)) && j + 1 < blocks.length && j + 1 - i < MAX_SPAN) {
      j += 1
      joined += `\n${lower[j]}`
    }
    if (!want.every(term => joined.includes(term))) continue
    const span = j - i + 1
    const score = (phrase && joined.replace(/\s+/g, ' ').includes(phrase) ? 80 : 0) + (MAX_SPAN - span) * 15
    found.push({
      line: blocks[i].start,
      endLine: blocks[j].end,
      text: blocks.slice(i, j + 1).map(block => block.text).join('\n\n'),
      score,
    })
    // Later lines lose ties. Once the requested slots have maximum scores,
    // no subsequent passage can enter the result.
    if (score === bestScore && ++bestCount === limit) break
    i = j
  }
  return found.sort((a, b) => (b.score - a.score) || (a.line - b.line)).slice(0, limit)
}

/** A window of `text` around the first place the query or a term occurs. */
export function documentSearchExcerpt(text, query, terms, max = 260) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  const lower = normalized.toLowerCase()
  const needles = [query, ...terms].map(s => String(s || '').toLowerCase()).filter(Boolean)
  let idx = needles.map(needle => lower.indexOf(needle)).find(i => i >= 0)
  if (idx == null || idx < 0) idx = 0
  const start = Math.max(0, idx - Math.floor(max / 3))
  const end = Math.min(normalized.length, start + max)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < normalized.length ? '…' : ''
  return `${prefix}${normalized.slice(start, end)}${suffix}`
}
